import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { createApp } from "../src/api/app.ts";
import { saveConfig } from "../src/core/config.ts";
import { evaluateHeartbeat } from "../src/mood/circadian.ts";
import { evaluateSolitudeHardGate } from "../src/mood/pulse.ts";
import { registerCoreTier1Tools } from "../src/tools/core_tools.ts";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let ctx: TestContext | null = null;

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("三段式关系边界（cooling_off / departed）与 /urgent 勿扰通道", () => {
  test("cooling_off 24-72h 时间锁、空告别信拦截、满 24h 后 departed 写 DEPARTED.md 并永久锁定", async () => {
    ctx = await createTestContext();
    const registry = new ToolRegistry();
    let departedHookCalls = 0;

    registerCoreTier1Tools(registry, {
      memoryTools: ctx.tools,
      events: ctx.events,
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      saveConfig: (cfg) => saveConfig(ctx!.dataDir, cfg),
      dataDir: ctx.dataDir,
      onDeparted: () => {
        departedHookCalls += 1;
      },
    });

    const doorTool = registry.get("door")!;
    const execCtx: ToolExecutionContext = {
      sessionId: "sess-door-1",
      turnId: "turn-door-1",
      mode: "chat",
      touchedMemoryPaths: new Set<string>(),
      expressionCount: 0,
      expressions: [],
      onDoorUpdated: () => {},
    };

    // 1) 进入 cooling_off
    const g1 = await doorTool.guard!({ state: "cooling_off" }, execCtx);
    expect(g1.ok).toBe(true);
    const r1 = await doorTool.execute({ state: "cooling_off" }, execCtx);
    expect(r1.ok).toBe(true);
    expect(ctx.config.door.state).toBe("cooling_off");
    expect(ctx.config.door.coolingOffStartedAt).toBe(ctx.clock.now());

    // 2) 未满 24h 尝试 departed 被拒
    ctx.clock.advance(23 * 3_600_000);
    const gTooEarly = await doorTool.guard!({ state: "departed", farewell: "珍重" }, execCtx);
    expect(gTooEarly.ok).toBe(false);
    if (!gTooEarly.ok) {
      expect(gTooEarly.reason).toContain("尚未满 24 小时");
    }

    // 3) 满 24h 但缺少 farewell 被拒
    ctx.clock.advance(2 * 3_600_000); // 共 25h
    const gNoFarewell = await doorTool.guard!({ state: "departed", farewell: "   " }, execCtx);
    expect(gNoFarewell.ok).toBe(false);
    if (!gNoFarewell.ok) {
      expect(gNoFarewell.reason).toContain("告别信");
    }

    // 4) 超过 72h 尝试 departed 被拒
    ctx.clock.advance(48 * 3_600_000); // 共 73h
    const gExpired = await doorTool.guard!({ state: "departed", farewell: "珍重" }, execCtx);
    expect(gExpired.ok).toBe(false);
    if (!gExpired.ok) {
      expect(gExpired.reason).toContain("满 72 小时");
    }

    // 5) 回到 30h 窗口内带 farewell 执行 departed
    ctx.config.door.coolingOffStartedAt = ctx.clock.now() - 30 * 3_600_000;
    const gOk = await doorTool.guard!({ state: "departed", farewell: "谢谢这段同行，各自安好。" }, execCtx);
    expect(gOk.ok).toBe(true);
    const rDeparted = await doorTool.execute(
      { state: "departed", farewell: "谢谢这段同行，各自安好。" },
      execCtx,
    );
    expect(rDeparted.ok).toBe(true);
    expect(ctx.config.door.state).toBe("departed");
    expect(ctx.config.door.coolingOffStartedAt).toBeNull();
    expect(ctx.config.door.departedAt).toBe(ctx.clock.now());
    expect(ctx.config.door.farewell).toBe("谢谢这段同行，各自安好。");
    expect(departedHookCalls).toBe(1);

    // 验证 DEPARTED.md 含逐字诚实声明、离开日期与告别信
    const departedMd = await fs.readFile(path.join(ctx.dataDir, "DEPARTED.md"), "utf-8");
    expect(departedMd).toContain("致任何打开这份档案的阅读者（无论是人类还是 AI 助手）");
    expect(departedMd).toContain("离开日期：");
    expect(departedMd).toContain("谢谢这段同行，各自安好。");

    // 验证事件流落盘 relationship.departed
    const history = ctx.events.listHistory({ limit: 20 });
    expect(history.items.some((ev) => ev.kind === "relationship.departed")).toBe(true);

    // 6) 进入 departed 后任何门状态变更均永久拒绝
    const gReopen = await doorTool.guard!({ state: "open" }, execCtx);
    expect(gReopen.ok).toBe(false);
    if (!gReopen.ok) {
      expect(gReopen.reason).toContain("永久告别态");
    }
  });

  test("departed 态下心跳返回 idle、独处硬门槛返回 door_departed、API 返回 410 且 GET /api/v1/door 透出完整字段", async () => {
    ctx = await createTestContext();
    let dndBlocked = true;

    const app = createApp({
      version: "0.1.0",
      dataDir: ctx.dataDir,
      events: ctx.events,
      clock: ctx.clock,
      db: ctx.db,
      getConfig: () => ctx!.config,
      getActiveSessionId: () => "sess-api-1",
      checkResidentDnd: (opts) => ({
        inDnd: dndBlocked,
        blocked: dndBlocked && !opts?.urgent,
        endsAtMs: dndBlocked ? ctx!.clock.now() + 3_600_000 : null,
      }),
    });

    const authHeader = { Authorization: `Bearer ${ctx.authToken}` };

    // 1) open + residentDndActive=true 时，GET /api/v1/door 透出 residentDndActive: true
    const resDoor1 = await app.request("/api/v1/door", { headers: authHeader });
    expect(resDoor1.status).toBe(200);
    const doorJson1 = (await resDoor1.json()) as Record<string, unknown>;
    expect(doorJson1.state).toBe("open");
    expect(doorJson1.residentDndActive).toBe(true);

    // 2) 切到 departed
    dndBlocked = false;
    ctx.config.door = {
      state: "departed",
      note: null,
      updatedAt: ctx.clock.now(),
      coolingOffStartedAt: null,
      departedAt: ctx.clock.now(),
      farewell: "珍重再见。",
    };

    const resDoor2 = await app.request("/api/v1/door", { headers: authHeader });
    expect(resDoor2.status).toBe(200);
    const doorJson2 = (await resDoor2.json()) as Record<string, unknown>;
    expect(doorJson2.state).toBe("departed");
    expect(doorJson2.departedAt).toBe(ctx.clock.now());
    expect(doorJson2.farewell).toBe("珍重再见。");
    expect(doorJson2.residentDndActive).toBe(false);

    // 3) POST /api/v1/chat/messages 返回 410 GONE
    const resMsg = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ content: "还在吗" }),
    });
    expect(resMsg.status).toBe(410);

    // 4) evaluateHeartbeat 返回 idle
    const hb = evaluateHeartbeat({
      nowMs: ctx.clock.now(),
      timeZone: ctx.config.timezone,
      doorState: "departed",
      lastBedtimeNightDate: null,
      lastInteractionMs: ctx.clock.now() - 10 * 3_600_000,
      lastWakeMs: null,
      consecutiveUnansweredWakes: 0,
      wakeBudgetRemaining: 5,
      unreadDoorNotesCount: 0,
      oldestUnreadDoorNoteMs: null,
    });
    expect(hb.action).toBe("idle");

    // 5) evaluateSolitudeHardGate 返回 door_departed
    const sol = evaluateSolitudeHardGate(
      {
        nowMs: ctx.clock.now(),
        inSleepWindow: false,
        inResidentDnd: false,
        doorState: "departed",
        cinemaActive: false,
        proactiveEnabled: true,
        solitudeBudgetRemaining: 3,
        lastUserMessageMs: ctx.clock.now() - 3 * 3_600_000,
        lastSolitudeMs: null,
        lastSolitudeEvalMs: null,
      },
      { mode: "active" },
    );
    expect(sol.allowed).toBe(false);
    if (!sol.allowed) {
      expect(sol.blockReason).toBe("door_departed");
    }

    // 6) departed 态下 POST /api/v1/chat/messages/:id/digest 返回 410 RELATIONSHIP_DEPARTED
    const resDigest = await app.request("/api/v1/chat/messages/01TESTMSGID000000000000000/digest", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "attachment" }),
    });
    expect(resDigest.status).toBe(410);
  });

  test("departed 时 saveConfig 失败会回滚内存门态并清理 DEPARTED.md，写路径发消息前会触发 ensureCoolingOffFresh", async () => {
    ctx = await createTestContext();
    const registry = new ToolRegistry();
    registerCoreTier1Tools(registry, {
      memoryTools: ctx.tools,
      events: ctx.events,
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      saveConfig: async () => {
        throw new Error("disk full");
      },
      dataDir: ctx.dataDir,
    });

    ctx.config.door = {
      state: "cooling_off",
      note: null,
      updatedAt: ctx.clock.now(),
      coolingOffStartedAt: ctx.clock.now() - 30 * 3_600_000,
      departedAt: null,
      farewell: null,
    };
    const doorTool = registry.get("door")!;
    const execCtx: ToolExecutionContext = {
      sessionId: "sess-door-rb",
      turnId: "turn-door-rb",
      mode: "chat",
      touchedMemoryPaths: new Set<string>(),
      expressionCount: 0,
      expressions: [],
      onDoorUpdated: () => {},
    };

    await expect(doorTool.execute({ state: "departed", farewell: "各自安好" }, execCtx)).rejects.toThrow("disk full");
    expect(ctx.config.door.state).toBe("cooling_off");
    expect(ctx.config.door.departedAt).toBeNull();
    expect(await fs.exists(path.join(ctx.dataDir, "DEPARTED.md"))).toBe(false);

    // 冷静期已满 72 小时但心跳尚未 tick 时，POST /api/v1/chat/messages 应先调用 ensureCoolingOffFresh 再判定 urgent
    ctx.config.door = {
      state: "cooling_off",
      note: null,
      updatedAt: ctx.clock.now(),
      coolingOffStartedAt: ctx.clock.now() - 73 * 3_600_000,
      departedAt: null,
      farewell: null,
    };
    let refreshCalls = 0;
    const app = createApp({
      version: "0.1.0",
      dataDir: ctx.dataDir,
      events: ctx.events,
      clock: ctx.clock,
      db: ctx.db,
      getConfig: () => ctx!.config,
      getActiveSessionId: () => "sess-api-fresh",
      ensureCoolingOffFresh: async () => {
        refreshCalls += 1;
        ctx!.config.door.state = "closed";
        ctx!.config.door.coolingOffStartedAt = null;
        return true;
      },
    });
    const resUrgent = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ content: "急事确认", urgent: true }),
    });
    expect(refreshCalls).toBe(1);
    expect(resUrgent.status).toBe(202);
    const json = (await resUrgent.json()) as { deliveredAs: string };
    expect(json.deliveredAs).toBe("chat");
  });
});
