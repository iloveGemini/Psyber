import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { toTimelineItem } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { DEFAULT_CINEMA_CONFIG, loadOrCreateConfig, saveConfig } from "../src/core/config.ts";
import { MediaStore } from "../src/core/media.ts";
import { DirectEngine } from "../src/engine/direct.ts";
import { foldHistoricalToolResult } from "../src/engine/tool_result_folding.ts";
import { CinemaActivityPlugin } from "../src/extensions/cinema.ts";
import { createFakeInProcessBridge } from "./helpers/fake_cowatch_bridge.ts";
import type { HubService } from "../src/extensions/hub/service.ts";
import { registerHubTools } from "../src/extensions/hub/tools.ts";
import type { HubItemRecord } from "../src/extensions/hub/types.ts";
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
  type WatchInviteCardRecord,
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
    watchInvites: [],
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
        inProcessBridge: createFakeInProcessBridge({ fetchImpl: mockFetch }),
        allowAutoSpawn: false,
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

  test("hub.invite_watch 关联 OpenList 影院片源、不固化 lastFile、校验 episode_path 并支持去重", async () => {
    const registry = new ToolRegistry();
    const screenItem: HubItemRecord = {
      id: "hub_screen_1",
      kind: "screen",
      title: "花样年华",
      subtitle: "In the Mood for Love",
      matchKey: "花样年华",
      creator: "王家卫",
      year: 2000,
      overview: "1962年的香港",
      coverMediaHash: "hash_cover_1",
      coverUrl: "/api/v1/media/hash_cover_1",
      tags: ["剧情", "爱情"],
      localPath: null,
      externalRef: null,
      memoryThreadPath: null,
      meta: {
        mediaType: "movie",
        watchSource: {
          kind: "openlist",
          openlistPath: "/电影/花样年华.2000.mkv",
          openlistIsDir: false,
          openlistLastFile: "/电影/花样年华.2000.mkv",
          updatedAt: 1766800000000,
        },
      },
      createdBy: "user",
      lockedFields: [],
      enrichStatus: "done",
      enrichedAt: null,
      createdAt: 1766800000000,
      updatedAt: 1766800000000,
    };
    const tvItem: HubItemRecord = {
      ...screenItem,
      id: "hub_tv_1",
      title: "繁花",
      meta: {
        mediaType: "tv",
        watchSource: {
          kind: "openlist",
          openlistPath: "/剧集/繁花",
          openlistIsDir: true,
          openlistLastFile: "/剧集/繁花/S01E01.mkv",
          updatedAt: 1766800000000,
        },
      },
    };
    const bookItem: HubItemRecord = {
      ...screenItem,
      id: "hub_book_1",
      kind: "book",
      title: "百年孤独",
      meta: {},
    };
    const fakeHub = {
      isEnabled: () => true,
      getItemById: (id: string) =>
        id === "hub_screen_1"
          ? screenItem
          : id === "hub_tv_1"
            ? tvItem
            : id === "hub_book_1"
              ? bookItem
              : null,
      findItemByTitle: (kind: string, title: string) =>
        kind === "screen" && title === "花样年华" ? screenItem : null,
    } as unknown as HubService;

    registerHubTools(registry, fakeHub);

    const emitted: WatchInviteCardRecord[] = [];
    const ctx = makeToolCtx({
      onWatchInviteCard: (card) => emitted.push(card),
    });

    // 1. 通过 item_id 发起，自动带上海报与 OpenList 片源，但不固化 openlistLastFile 快照
    const res1 = await registry.invoke(
      "hub.invite_watch",
      { item_id: "hub_screen_1", note: "今晚一起重温？" },
      ctx,
    );
    expect(res1.ok).toBe(true);
    expect(res1.output).toContain("OpenList");
    expect(ctx.watchInvites?.length).toBe(1);
    expect(emitted.length).toBe(1);
    expect(emitted[0]?.itemId).toBe("hub_screen_1");
    expect(emitted[0]?.title).toBe("花样年华");
    expect(emitted[0]?.year).toBe(2000);
    expect(emitted[0]?.mediaType).toBe("movie");
    expect(emitted[0]?.coverUrl).toBe("/api/v1/media/hash_cover_1");
    expect(emitted[0]?.watchSource?.kind).toBe("openlist");
    expect(emitted[0]?.watchSource?.openlistPath).toBe("/电影/花样年华.2000.mkv");
    expect(emitted[0]?.watchSource?.openlistLastFile).toBeUndefined();

    // 2. 同片重复发起时保留原卡片 id 并覆盖内容
    const firstId = emitted[0]!.id;
    const res1Dup = await registry.invoke(
      "hub.invite_watch",
      { item_id: "hub_screen_1", note: "改今晚九点看？" },
      ctx,
    );
    expect(res1Dup.ok).toBe(true);
    expect(ctx.watchInvites?.length).toBe(1);
    expect(ctx.watchInvites?.[0]?.id).toBe(firstId);
    expect(ctx.watchInvites?.[0]?.note).toBe("改今晚九点看？");

    // 3. 剧集目录校验 episode_path（拦截越界 / 目录本身 / 穿越，放行目录内分集且不固化 lastFile）
    const resBadTraversal = await registry.invoke(
      "hub.invite_watch",
      { item_id: "hub_tv_1", episode_path: "/剧集/繁花/../其他剧/E01.mkv" },
      ctx,
    );
    expect(resBadTraversal.ok).toBe(false);
    const resBadOutside = await registry.invoke(
      "hub.invite_watch",
      { item_id: "hub_tv_1", episode_path: "/剧集/其他剧/E01.mkv" },
      ctx,
    );
    expect(resBadOutside.ok).toBe(false);
    const resBadSelfDir = await registry.invoke(
      "hub.invite_watch",
      { item_id: "hub_tv_1", episode_path: "/剧集/繁花" },
      ctx,
    );
    expect(resBadSelfDir.ok).toBe(false);
    const resValidEp = await registry.invoke(
      "hub.invite_watch",
      { item_id: "hub_tv_1", episode_path: "/剧集/繁花/S01E03.mkv", episode_label: "第 3 集" },
      ctx,
    );
    expect(resValidEp.ok).toBe(true);
    expect(ctx.watchInvites?.length).toBe(2);
    expect(ctx.watchInvites?.[1]?.episodePath).toBe("/剧集/繁花/S01E03.mkv");
    expect(ctx.watchInvites?.[1]?.watchSource?.openlistLastFile).toBeUndefined();

    // 4. 单文件片源和自由片名禁止传 episode_path
    const resSingleEp = await registry.invoke(
      "hub.invite_watch",
      { item_id: "hub_screen_1", episode_path: "/电影/花样年华.2000.mkv" },
      ctx,
    );
    expect(resSingleEp.ok).toBe(false);
    const resFreeEp = await registry.invoke(
      "hub.invite_watch",
      { title: "重庆森林", episode_path: "/电影/重庆森林.mkv" },
      ctx,
    );
    expect(resFreeEp.ok).toBe(false);

    // 5. 不存在的 item_id 被拒绝
    const resMissingId = await registry.invoke(
      "hub.invite_watch",
      { item_id: "hub_not_exists" },
      ctx,
    );
    expect(resMissingId.ok).toBe(false);

    // 6. 自由片名（不在架子上）-> 仍可发邀请卡，无 watchSource
    const res2 = await registry.invoke(
      "hub.invite_watch",
      { title: "重庆森林", note: "要不要看这部", episode_label: "重温场" },
      ctx,
    );
    expect(res2.ok).toBe(true);
    expect(ctx.watchInvites?.length).toBe(3);
    expect(emitted[emitted.length - 1]?.itemId).toBeUndefined();
    expect(emitted[emitted.length - 1]?.title).toBe("重庆森林");
    expect(emitted[emitted.length - 1]?.episodeLabel).toBe("重温场");
    expect(emitted[emitted.length - 1]?.watchSource).toBeUndefined();

    // 7. 非影视作品（book）被拒绝
    const res3 = await registry.invoke(
      "hub.invite_watch",
      { item_id: "hub_book_1" },
      ctx,
    );
    expect(res3.ok).toBe(false);
    expect(ctx.watchInvites?.length).toBe(3);

    // 8. 历史工具结果折叠保护：保留 hub.invite_watch 完整回执
    const receipt = res1.output;
    const folded = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: { name: "hub.invite_watch", arguments: { item_id: "hub_screen_1" } },
      content: receipt,
      isError: false,
    });
    expect(folded).toBe(receipt);
  });

  test("toTimelineItem 透出 watchInvites 且 DirectEngine 持久化观影邀请卡（含 wake [SILENT] 不吞卡）", async () => {
    const tc = await createTestContext();
    try {
      const registry = new ToolRegistry();
      registerCoreTier1Tools(registry, {
        memoryTools: tc.tools,
        events: tc.events,
        clock: tc.clock,
        getConfig: () => tc.config,
        saveConfig: (cfg) => saveConfig(tc.dataDir, cfg),
      });
      const fakeHub = {
        isEnabled: () => true,
        getItemById: () => null,
        findItemByTitle: () => null,
      } as unknown as HubService;
      registerHubTools(registry, fakeHub);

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
          id: "tc-watch-invite",
          name: "tool_call",
          args: {
            name: "hub.invite_watch",
            arguments: { title: "星际穿越", note: "晚上一起看吗？" },
          },
        },
      ]);
      mockChat.queueStream(() => [{ type: "text_delta", delta: "我把片子挑好了～" }]);

      const emitted: WatchInviteCardRecord[] = [];
      const res = await engine.runTurn({
        mode: "chat",
        userText: "今晚看什么电影",
        callbacks: {
          onWatchInviteCard: (card) => emitted.push(card),
        },
      });
      expect(emitted.length).toBe(1);
      expect(emitted[0]?.title).toBe("星际穿越");
      expect(res.message).toBeTruthy();

      const timelineItem = toTimelineItem(res.message!, tc.events) as Record<string, unknown>;
      const watchInvites = timelineItem.watchInvites as WatchInviteCardRecord[] | undefined;
      expect(watchInvites?.length).toBe(1);
      expect(watchInvites?.[0]?.title).toBe("星际穿越");
      expect(watchInvites?.[0]?.note).toBe("晚上一起看吗？");

      // 唤醒轮调用 hub.invite_watch 后即使输出 [SILENT]，也必须落成可见消息且不输出字面 [SILENT]
      mockChat.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-wake-watch-invite",
          name: "tool_call",
          args: {
            name: "hub.invite_watch",
            arguments: { title: "爱乐之城", note: "今晚留了一张邀请卡" },
          },
        },
      ]);
      mockChat.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);

      const wakeRes = await engine.runTurn({
        mode: "wake",
        wakeReason: "晚间空闲",
      });
      expect(wakeRes.silent).toBe(false);
      expect(wakeRes.message).toBeTruthy();
      expect(wakeRes.message?.content).toBe("");
      const wakeTimeline = toTimelineItem(wakeRes.message!, tc.events) as Record<string, unknown>;
      expect(wakeTimeline.silent).toBeUndefined();
      const wakeInvites = wakeTimeline.watchInvites as WatchInviteCardRecord[] | undefined;
      expect(wakeInvites?.length).toBe(1);
      expect(wakeInvites?.[0]?.title).toBe("爱乐之城");
    } finally {
      tc.db.close();
      await fs.rm(tc.dataDir, { recursive: true, force: true });
    }
  });
});
