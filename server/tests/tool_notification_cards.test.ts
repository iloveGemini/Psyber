import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { toTimelineItem } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { DEFAULT_CINEMA_CONFIG, loadOrCreateConfig, saveConfig } from "../src/core/config.ts";
import { MediaStore } from "../src/core/media.ts";
import { DirectEngine } from "../src/engine/direct.ts";
import { CinemaActivityPlugin } from "../src/extensions/cinema.ts";
import { registerScheduleTool } from "../src/extensions/schedule.ts";
import type { SpaceService } from "../src/extensions/space/service.ts";
import { registerSpaceTools } from "../src/extensions/space/tools.ts";
import type { DrawerAccessRequestRecord } from "../src/extensions/space/types.ts";
import { ResidentScheduleStore, type CursorStorage } from "../src/mood/schedule.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { EventStore } from "../src/store/events.ts";
import {
  ToolRegistry,
  registerCoreTier1Tools,
  type CinemaProposalCardRecord,
  type DrawerRequestCardRecord,
  type ScheduleCardRecord,
  type ToolExecutionContext,
} from "../src/tools/registry.ts";
import { createTestContext } from "./helpers.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

class MemoryCursorStorage implements CursorStorage {
  private readonly map = new Map<string, string>();
  getCursor(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setCursor(key: string, value: string): void {
    if (!value) this.map.delete(key);
    else this.map.set(key, value);
  }
}

function makeToolCtx(
  overrides: Partial<ToolExecutionContext> = {},
): ToolExecutionContext {
  return {
    turnId: "turn_test_1",
    sessionId: "sess_test_1",
    mode: "chat",
    touchedMemoryPaths: new Set<string>(),
    expressionCount: 0,
    expressions: [],
    shares: [],
    deskCards: [],
    musicHandovers: [],
    drawerRequests: [],
    scheduleCards: [],
    cinemaProposals: [],
    ...overrides,
  };
}

describe("前端工具通知卡片（抽屉查阅请求 / schedule / 伴看角色提案）", () => {
  test("drawer_request_access 与 drawer_respond_request（仅 decline）产出 DrawerRequestCardRecord", async () => {
    const clock = new VirtualClock(Date.parse("2026-12-27T12:00:00Z"), "Asia/Shanghai");
    const registry = new ToolRegistry();
    const fakeSpace = {
      async createRequestByResident(input: { noteId: string; reason?: string }): Promise<DrawerAccessRequestRecord> {
        return {
          id: "dreq_1",
          requester: "resident",
          targetOwner: "user",
          targetId: input.noteId,
          targetTitle: "年末心愿清单",
          reason: input.reason ?? "",
          status: "pending",
          shareEventId: null,
          deskPath: null,
          replyNote: "",
          createdAt: clock.now(),
          decidedAt: null,
        };
      },
      async decideRequestByResident(input: {
        id: string;
        decision: "approve_once" | "move_to_desk" | "decline";
        replyNote?: string;
      }) {
        const baseReq: DrawerAccessRequestRecord = {
          id: input.id,
          requester: "user",
          targetOwner: "resident",
          targetId: "note_r1",
          targetTitle: "我的小日记",
          reason: "想看看你写了什么",
          status:
            input.decision === "approve_once"
              ? "approved_once"
              : input.decision === "move_to_desk"
                ? "moved_to_desk"
                : "declined",
          shareEventId: null,
          deskPath: input.decision === "move_to_desk" ? "diary.md" : null,
          replyNote: input.replyNote ?? "",
          createdAt: clock.now() - 10_000,
          decidedAt: clock.now(),
        };
        if (input.decision === "approve_once") {
          return {
            request: baseReq,
            sharePayload: {
              title: "我的小日记",
              content: "今天晒了太阳",
              fromPrivatePath: "diary.md",
            },
          };
        }
        if (input.decision === "move_to_desk") {
          return {
            request: baseReq,
            deskPath: "diary.md",
            deskCard: {
              path: "diary.md",
              title: "我的小日记",
              action: "moved" as const,
              isMarkdown: true,
            },
          };
        }
        return { request: baseReq };
      },
      markDeskResidentUpdate() {},
    } as unknown as SpaceService;

    registerSpaceTools(registry, { space: fakeSpace, clock });

    const emitted: DrawerRequestCardRecord[] = [];
    const ctx = makeToolCtx({
      onDrawerRequestCard: (card) => emitted.push(card),
    });

    const reqRes = await registry.invoke(
      "drawer_request_access",
      { note_id: "note_u1", reason: "有点好奇你写了什么" },
      ctx,
    );
    expect(reqRes.ok).toBe(true);
    expect(ctx.drawerRequests?.length).toBe(1);
    expect(emitted.length).toBe(1);
    expect(emitted[0]?.id).toBe("dreq_1");
    expect(emitted[0]?.requester).toBe("resident");
    expect(emitted[0]?.status).toBe("pending");

    // approve_once 与 move_to_desk 已有分享卡/书桌卡，不重复发抽屉请求卡
    const approveRes = await registry.invoke(
      "drawer_respond_request",
      { request_id: "dreq_approve", decision: "approve_once", reply_note: "给你看一次" },
      ctx,
    );
    expect(approveRes.ok).toBe(true);
    expect(ctx.shares?.length).toBe(1);
    expect(ctx.drawerRequests?.length).toBe(1);

    const moveRes = await registry.invoke(
      "drawer_respond_request",
      { request_id: "dreq_move", decision: "move_to_desk" },
      ctx,
    );
    expect(moveRes.ok).toBe(true);
    expect(ctx.deskCards?.length).toBe(1);
    expect(ctx.drawerRequests?.length).toBe(1);

    // decline 分支没有分享卡/书桌卡，应发抽屉请求结果卡
    const declineRes = await registry.invoke(
      "drawer_respond_request",
      { request_id: "dreq_decline", decision: "decline", reply_note: "这篇还没写完呢" },
      ctx,
    );
    expect(declineRes.ok).toBe(true);
    expect(ctx.drawerRequests?.length).toBe(2);
    expect(emitted.length).toBe(2);
    expect(emitted[1]?.id).toBe("dreq_decline");
    expect(emitted[1]?.status).toBe("declined");
    expect(emitted[1]?.replyNote).toBe("这篇还没写完呢");
  });

  test("schedule 仅在 addAlarm 与 schedule 更新时产出 ScheduleCardRecord，只读查询不产出", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-sched-card-"));
    try {
      const clock = new VirtualClock(Date.parse("2026-12-27T04:00:00Z"), "Asia/Shanghai");
      const cfg = await loadOrCreateConfig(tmpDir, clock.now());
      cfg.timezone = "Asia/Shanghai";
      const store = new ResidentScheduleStore(new MemoryCursorStorage());
      const registry = new ToolRegistry();
      let updatedCalls = 0;

      registerScheduleTool(registry, {
        clock,
        getConfig: () => cfg,
        scheduleStore: store,
        onScheduleUpdated: () => {
          updatedCalls += 1;
        },
      });

      const emitted: ScheduleCardRecord[] = [];
      const ctx = makeToolCtx({
        onScheduleCard: (card) => emitted.push(card),
      });

      // 1. 只读查询不发卡
      const readRes = await registry.invoke("schedule", {}, ctx);
      expect(readRes.ok).toBe(true);
      expect(ctx.scheduleCards?.length).toBe(0);
      expect(emitted.length).toBe(0);

      // 2. addAlarm 发卡
      const alarmRes = await registry.invoke(
        "schedule",
        {
          addAlarm: {
            inMinutes: 30,
            note: "半小时后提醒喝水",
            mode: "solitude",
          },
        },
        ctx,
      );
      expect(alarmRes.ok).toBe(true);
      expect(updatedCalls).toBe(1);
      expect(ctx.scheduleCards?.length).toBe(1);
      expect(emitted[0]?.kind).toBe("add_alarm");
      expect(emitted[0]?.mode).toBe("solitude");
      expect(emitted[0]?.note).toBe("半小时后提醒喝水");
      expect(emitted[0]?.atText).toBeTruthy();

      // 3. 全量更新作息发卡
      const schedRes = await registry.invoke(
        "schedule",
        {
          schedule: {
            daily: [{ at: "21:30", note: "睡前打个招呼" }],
            dnd: [{ when: { time: { from: "00:30", to: "08:00" } }, note: "夜间休息" }],
          },
          why: "调整为晚上九点半打招呼，凌晨安静休息",
        },
        ctx,
      );
      expect(schedRes.ok).toBe(true);
      expect(updatedCalls).toBe(2);
      expect(ctx.scheduleCards?.length).toBe(2);
      expect(emitted[1]?.kind).toBe("update_schedule");
      expect(emitted[1]?.dailyCount).toBe(1);
      expect(emitted[1]?.dndCount).toBe(1);
      expect(emitted[1]?.why).toContain("九点半");
      expect((emitted[1]?.summaryLines ?? []).length).toBeGreaterThanOrEqual(2);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("cinema.save_character（提案分支）与 cinema.rename_character 产出 CinemaProposalCardRecord，纯文字更新不产出", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-cinema-card-"));
    try {
      const clock = new VirtualClock(Date.parse("2026-12-27T12:00:00Z"), "Asia/Shanghai");
      const cfg = await loadOrCreateConfig(tmpDir, clock.now());
      cfg.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        ...cfg.cinema,
        bridgeUrl: "http://127.0.0.1:18765",
        autoStart: false,
      };
      const db = openDatabase(path.join(tmpDir, "psyber.db"));
      runMigrations(db, clock.now());
      const events = new EventStore(db, clock);

      const mockFetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/api/characters/preview_crop")) {
          return new Response(
            JSON.stringify({
              ok: true,
              preview_id: "prev_1",
              source_progress: "12:03",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/preview_avatar")) {
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }
        if (url.includes("/api/characters")) {
          return new Response(
            JSON.stringify({
              ok: true,
              drama: "繁花",
              characters: [
                {
                  name: "阿宝",
                  drama: "繁花",
                  aliases: "宝总",
                  visual_traits: "西装革履",
                  current_outfit: "双排扣西装",
                  speech_relations: "沉稳",
                  has_avatar: true,
                  avatar_source: "still",
                  verified: true,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/save_character")) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const cinema = new CinemaActivityPlugin({
        db,
        events,
        clock,
        getConfig: () => cfg,
        getActiveSessionId: () => "sess_1",
        fetchImpl: mockFetch,
        allowAutoSpawn: false,
        useInProcessBridge: false,
      });

      const registry = new ToolRegistry();
      cinema.registerTools(registry);

      const emitted: CinemaProposalCardRecord[] = [];
      const ctx = makeToolCtx({
        onCinemaProposalCard: (card) => emitted.push(card),
      });

      // 1. 已有角色纯文字更新 -> 直接落盘，不发提案卡
      const textOnlyRes = await registry.invoke(
        "cinema.save_character",
        { name: "阿宝", current_outfit: "换了风衣", drama: "繁花" },
        ctx,
      );
      expect(textOnlyRes.ok).toBe(true);
      expect(ctx.cinemaProposals?.length).toBe(0);
      expect(emitted.length).toBe(0);

      // 2. 新角色（带抠图）-> 产出 create 提案卡
      const createRes = await registry.invoke(
        "cinema.save_character",
        {
          name: "玲子",
          visual_traits: "短发精明",
          from_panel: 2,
          drama: "繁花",
        },
        ctx,
      );
      expect(createRes.ok).toBe(true);
      expect(ctx.cinemaProposals?.length).toBe(1);
      expect(emitted[0]?.kind).toBe("create");
      expect(emitted[0]?.name).toBe("玲子");
      expect(emitted[0]?.drama).toBe("繁花");
      expect(emitted[0]?.fromPanel).toBe(2);

      // 3. 角色改名 -> 产出 rename 提案卡
      const renameRes = await registry.invoke(
        "cinema.rename_character",
        { old_name: "阿宝", new_name: "宝总", drama: "繁花" },
        ctx,
      );
      expect(renameRes.ok).toBe(true);
      expect(ctx.cinemaProposals?.length).toBe(2);
      expect(emitted[1]?.kind).toBe("rename");
      expect(emitted[1]?.oldName).toBe("阿宝");
      expect(emitted[1]?.name).toBe("宝总");

      db.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("toTimelineItem 透出 drawerRequests / scheduleCards / cinemaProposals", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-timeline-cards-"));
    try {
      const clock = new VirtualClock(Date.parse("2026-12-27T12:00:00Z"), "Asia/Shanghai");
      const db = openDatabase(path.join(tmpDir, "psyber.db"));
      runMigrations(db, clock.now());
      const events = new EventStore(db, clock);

      const { event } = events.append({
        sessionId: "sess_1",
        role: "assistant",
        kind: "chat",
        content: "已经帮你记下了",
        metadata: {
          drawerRequests: [
            {
              id: "dreq_9",
              requester: "resident",
              targetOwner: "user",
              targetId: "n1",
              targetTitle: "旅行备忘",
              reason: "想看看攻略",
              status: "pending",
              replyNote: "",
              createdAt: clock.now(),
            },
          ],
          scheduleCards: [
            {
              kind: "add_alarm",
              alarmId: "alm_1",
              atText: "2026-12-27 21:00",
              mode: "chat",
              note: "晚上聊聊",
              updatedAt: clock.now(),
            },
          ],
          cinemaProposals: [
            {
              id: "prop_1",
              kind: "create",
              drama: "繁花",
              name: "汪小姐",
              aliases: "小汪",
              visualTraits: "戴眼镜",
              currentOutfit: "格子外套",
              speechRelations: "外贸公司",
              createdAt: clock.now(),
            },
          ],
        },
      });

      const item = toTimelineItem(event, events) as Record<string, unknown>;
      expect(Array.isArray(item.drawerRequests)).toBe(true);
      expect(Array.isArray(item.scheduleCards)).toBe(true);
      expect(Array.isArray(item.cinemaProposals)).toBe(true);
      expect((item.drawerRequests as DrawerRequestCardRecord[])[0]?.id).toBe("dreq_9");
      expect((item.scheduleCards as ScheduleCardRecord[])[0]?.kind).toBe("add_alarm");
      expect((item.cinemaProposals as CinemaProposalCardRecord[])[0]?.name).toBe("汪小姐");

      // 通过 drawerRequestMap 回填实时状态（模拟用户在抽屉页或另一端已处理该请求）
      const hydrated = toTimelineItem(event, events, {
        drawerRequestMap: new Map<string, DrawerAccessRequestRecord>([
          [
            "dreq_9",
            {
              id: "dreq_9",
              requester: "resident",
              targetOwner: "user",
              targetId: "n1",
              targetTitle: "旅行备忘",
              reason: "想看看攻略",
              status: "approved_once",
              shareEventId: "ev_share_1",
              deskPath: null,
              replyNote: "给你看啦",
              createdAt: clock.now(),
              decidedAt: clock.now() + 5_000,
            },
          ],
        ]),
      }) as Record<string, unknown>;
      const hydratedReq = (hydrated.drawerRequests as DrawerRequestCardRecord[])[0];
      expect(hydratedReq?.status).toBe("approved_once");
      expect(hydratedReq?.replyNote).toBe("给你看啦");
      expect(hydratedReq?.decidedAt).toBe(clock.now() + 5_000);

      db.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("wake 静默轮 [SILENT] 仍保留 scheduleCards 元数据以对齐实时 SSE 与账本", async () => {
    const tc = await createTestContext();
    try {
      const store = new ResidentScheduleStore(new MemoryCursorStorage());
      const registry = new ToolRegistry();
      registerCoreTier1Tools(registry, {
        memoryTools: tc.tools,
        events: tc.events,
        clock: tc.clock,
        getConfig: () => tc.config,
        saveConfig: (cfg) => saveConfig(tc.dataDir, cfg),
      });
      registerScheduleTool(registry, {
        clock: tc.clock,
        getConfig: () => tc.config,
        scheduleStore: store,
        onScheduleUpdated: () => {},
      });
      const mockChat = new MockChatModel();
      const media = new MediaStore(tc.db, tc.dataDir);
      const engine = new DirectEngine({
        dataDir: tc.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: tc.clock,
        getConfig: () => tc.config,
        events: tc.events,
        memoryIndex: tc.index,
        registry,
        chatModel: mockChat,
        db: tc.db,
        media,
        retryDelaysMs: [0, 0],
      });

      mockChat.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-wake-sched",
          name: "tool_call",
          args: {
            name: "schedule",
            arguments: {
              addAlarm: { inMinutes: 20, note: "安静自约", mode: "solitude" },
            },
          },
        },
      ]);
      mockChat.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);

      const emittedCards: ScheduleCardRecord[] = [];
      const res = await engine.runTurn({
        mode: "wake",
        wakeReason: "独处自处轮",
        callbacks: {
          onScheduleCard: (card) => emittedCards.push(card),
        },
      });
      expect(res.silent).toBe(true);
      expect(emittedCards.length).toBe(1);
      const storedCards = res.message?.metadata?.scheduleCards as ScheduleCardRecord[] | undefined;
      expect(storedCards?.length).toBe(1);
      expect(storedCards?.[0]?.kind).toBe("add_alarm");
      expect(storedCards?.[0]?.mode).toBe("solitude");
      expect(storedCards?.[0]?.note).toBe("安静自约");
    } finally {
      tc.db.close();
      await fs.rm(tc.dataDir, { recursive: true, force: true });
    }
  });
});
