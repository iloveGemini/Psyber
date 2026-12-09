import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { saveConfig } from "../src/core/config.ts";
import { registerScheduleTool } from "../src/extensions/schedule.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import {
  ResidentScheduleStore,
  computeNextScheduleDelayMs,
  evaluateDnd,
  findPendingDue,
  parseAlarmTimeMs,
  parseResidentSchedule,
  type CursorStorage,
} from "../src/mood/schedule.ts";
import type { NotificationPayload } from "../src/notifications/hub.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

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

describe("Psyber 自主作息（Psyche 风格：daily / alarms / dnd / 每日唤醒额度）", () => {
  test("parseResidentSchedule / evaluateDnd / findPendingDue 确定性与夏令时安全校验", () => {
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 10, 29, 13, 0, 0), tz); // 2026-11-29 21:00

    // 本地壁钟与带时区 ISO 一致，非法日期拒绝
    expect(parseAlarmTimeMs("2026-11-29 21:30", tz)).toBe(
      parseAlarmTimeMs("2026-11-29T21:30:00+08:00", tz),
    );
    expect(parseAlarmTimeMs("2026-02-31 10:00", tz)).toBeNull();

    // 夏令时切换日校验（America/Los_Angeles 2026-03-08 02:00 跳 03:00）
    const dstTz = "America/Los_Angeles";
    const dstParsed = parseAlarmTimeMs("2026-03-08 09:00", dstTz);
    const dstIso = parseAlarmTimeMs("2026-03-08T09:00:00-07:00", dstTz);
    expect(dstParsed).toBe(dstIso);

    // 校验过去时间、重复 daily、非法 except 字段均抛出 ScheduleError
    expect(() =>
      parseResidentSchedule(
        { alarms: [{ at: "2026-11-29 20:00", note: "过去时间" }] },
        clock.now(),
        tz,
      ),
    ).toThrow();
    expect(() =>
      parseResidentSchedule(
        { daily: [{ at: "21:30", note: "A" }, { at: "21:30", note: "B" }] },
        clock.now(),
        tz,
      ),
    ).toThrow();
    expect(() =>
      parseResidentSchedule(
        { dnd: [{ when: { time: { from: "01:00", to: "08:00" } }, except: { user: true } }] },
        clock.now(),
        tz,
      ),
    ).toThrow();

    // 合法全量作息解析
    const sched = parseResidentSchedule(
      {
        daily: [
          { at: "21:30", note: "写睡前故事" },
          { at: "20:50", note: "今日已过点，写入后不应补响" },
        ],
        alarms: [{ id: "once-1", at: "2026-11-29 21:15", note: "提醒喝水" }],
        dnd: [
          { when: { time: { from: "01:00", to: "08:30" } }, except: { urgent: true }, note: "睡觉" },
          { when: { time: { from: "14:00", to: "15:00" } }, note: "午后独处" },
        ],
      },
      clock.now(),
      tz,
    );

    const record = { schedule: sched, why: "按自己的节奏排作息", updatedAt: clock.now() };
    // 21:00 刚写完作息：20:50 早于 updatedAt，绝不当场误响
    expect(findPendingDue(record, {}, clock.now(), tz, null)).toEqual([]);
    expect(computeNextScheduleDelayMs(record, {}, null, clock.now(), tz)).toBe(15 * 60_000);

    // 21:15：一次性闹钟到点；若 10 分钟前刚聊过则 awakeAtDue=true（不扣额度）
    clock.jumpToWallClock(2026, 11, 29, 21, 15, 0);
    const due1 = findPendingDue(record, {}, clock.now(), tz, clock.now() - 10 * 60_000);
    expect(due1.length).toBe(1);
    expect(due1[0]!.by).toBe("alarm");
    expect(due1[0]!.awakeAtDue).toBe(true);

    // dnd 判定：02:00 命中睡觉勿扰，普通消息被拦，urgent=true 放行
    clock.jumpToWallClock(2026, 11, 30, 2, 0, 0);
    const dndNormal = evaluateDnd(sched, clock.now(), tz, { urgent: false });
    expect(dndNormal.inDnd).toBe(true);
    expect(dndNormal.blocked).toBe(true);
    const dndUrgent = evaluateDnd(sched, clock.now(), tz, { urgent: true });
    expect(dndUrgent.inDnd).toBe(true);
    expect(dndUrgent.blocked).toBe(false);

    // 14:30 命中无 except 的午后独处勿扰：即使 urgent=true 也不立刻叫醒
    clock.jumpToWallClock(2026, 11, 30, 14, 30, 0);
    expect(evaluateDnd(sched, clock.now(), tz, { urgent: true }).blocked).toBe(true);
  });

  test("Tier 3 schedule 工具：无参查看 + schedule+why 全量替换", async () => {
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 10, 29, 13, 0, 0), tz); // 2026-11-29 21:00
    const store = new ResidentScheduleStore(new MemoryCursorStorage());
    let updatedCount = 0;
    const registry = new ToolRegistry();
    registerScheduleTool(registry, {
      clock,
      getConfig: () =>
        ({
          instanceId: "test-id",
          timezone: tz,
          door: { state: "open", note: null, updatedAt: clock.now() },
          auth: { devices: [] },
          circadian: {
            sleepStart: "23:30",
            sleepEnd: "07:30",
            heartbeatIntervalMin: 30,
            proactiveEnabled: true,
            dailyWakeBudget: 3,
            proactiveMinGapMin: 240,
            proactiveCooldownMin: 180,
          },
        }),
      scheduleStore: store,
      onScheduleUpdated: () => {
        updatedCount += 1;
      },
    });

    const ctx = {
      turnId: "t1",
      sessionId: "s1",
      mode: "chat" as const,
      touchedMemoryPaths: new Set<string>(),
      expressionCount: 0,
      expressions: [],
    };

    const emptyView = await registry.invoke("schedule", {}, ctx);
    expect(emptyView.ok).toBe(true);
    expect(emptyView.output).toContain("还没排过作息");
    expect(emptyView.output).toContain("0/3");

    // 缺少 why 被拒
    const noWhy = await registry.invoke(
      "schedule",
      { schedule: { daily: [{ at: "21:30", note: "写故事" }] } },
      ctx,
    );
    expect(noWhy.ok).toBe(false);

    // 正常全量替换
    const setRes = await registry.invoke(
      "schedule",
      {
        schedule: {
          daily: [{ at: "21:30", note: "写睡前故事" }],
          alarms: [{ id: "water", at: "2026-11-29 21:45", note: "提醒喝水" }],
          dnd: [{ when: { time: { from: "01:00", to: "08:30" } }, except: { urgent: true } }],
        },
        why: "给自己排每晚写故事与夜间睡眠勿扰",
      },
      ctx,
    );
    expect(setRes.ok).toBe(true);
    expect(updatedCount).toBe(1);
    expect(setRes.output).toContain("21:30");
    expect(setRes.output).toContain("water");
    expect(setRes.output).toContain("01:00–08:30");
  });

  test("Runtime 端到端：每日唤醒额度、夜间闹钟穿透离线推送、dnd 暂缓普通消息与出勿扰合并回复", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-sched-e2e-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 10, 29, 13, 0, 0), tz); // 2026-11-29 21:00
    const mockModel = new MockChatModel();
    const sentNotifs: NotificationPayload[] = [];

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      desktopSender: async (payload) => {
        sentNotifs.push(payload);
      },
    });

    try {
      const token = "psyber-schedule-e2e-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-sched-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Test Client",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);

      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      // 1) /settings 校验 dailyWakeBudget（非法 99 拒收，合法 1 放行）
      const badBudget = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ circadian: { dailyWakeBudget: 99 } }),
      });
      expect(badBudget.status).toBe(400);

      const setBudget = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ circadian: { dailyWakeBudget: 1 } }),
      });
      expect(setBudget.status).toBe(200);

      // 2) 由 Psyber 通过 schedule 自主排作息（通过聊天工具调用写入）
      mockModel.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-sched-1",
          name: "tool_call",
          args: {
            name: "schedule",
            arguments: {
              schedule: {
                daily: [{ at: "23:45", note: "睡前写几句随笔" }],
                alarms: [
                  { id: "a1", at: "2026-11-29 23:50", note: "第一条夜间闹钟" },
                  { id: "a2", at: "2026-11-29 23:55", note: "超额度的第二条闹钟" },
                ],
                dnd: [
                  {
                    when: { time: { from: "01:00", to: "08:00" } },
                    except: { urgent: true },
                    note: "夜间休息",
                  },
                ],
              },
              why: "按自己的作息习惯排定点与夜间勿扰",
            },
          },
        },
      ]);
      mockModel.queueStream(() => [{ type: "text_delta", delta: "好，我把自己的作息排好了。" }]);

      const initChat = await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "你按自己的习惯排一下作息吧" }),
      });
      expect(initChat.status).toBe(202);
      await runtime.engine.waitForTurnIdle();

      // GET /settings 应能只读看到 residentSchedule
      const getSettings = await runtime.app.request("/api/v1/settings", { method: "GET", headers });
      expect(getSettings.status).toBe(200);
      const snap = (await getSettings.json()) as {
        circadian: { dailyWakeBudget: number };
        residentSchedule: {
          schedule: { daily: unknown[]; alarms: unknown[]; dnd: unknown[] } | null;
          budget: { used: number; limit: number };
        };
      };
      expect(snap.circadian.dailyWakeBudget).toBe(1);
      expect(snap.residentSchedule.schedule?.daily.length).toBe(1);
      expect(snap.residentSchedule.schedule?.alarms.length).toBe(2);
      expect(snap.residentSchedule.schedule?.dnd.length).toBe(1);

      // 3) 23:45（处于用户夜间免打扰窗 23:30-07:30 内，且距上次互动 > 30m）触发每日定点：消耗 1/1 额度且离线通知穿透睡眠窗
      mockModel.queueStream(() => [{ type: "text_delta", delta: "23:45 到点写随笔啦。" }]);
      clock.jumpToWallClock(2026, 11, 29, 23, 45, 0);
      const t1 = await runtime.tickHeartbeat();
      expect(t1.action).toBe("alarm");
      expect(sentNotifs.length).toBe(1);

      // 4) 23:50 第一条一次性闹钟到点，但今日额度 1/1 已用完 -> 静默跳过不唤醒
      clock.jumpToWallClock(2026, 11, 29, 23, 50, 0);
      const t2 = await runtime.tickHeartbeat();
      expect(t2.action).toBe("idle");

      // 5) 23:55 第二条一次性闹钟到点时用户正好发聊天消息 -> 随当前对话 inline 递送，不额外 wake
      mockModel.queueStream(() => [{ type: "text_delta", delta: "刚好聊到这，闹钟我也看到了。" }]);
      clock.jumpToWallClock(2026, 11, 29, 23, 55, 0);
      const chatDuringAlarm = await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "还没睡呢" }),
      });
      expect(chatDuringAlarm.status).toBe(202);
      await runtime.engine.waitForTurnIdle();
      // 已被 inline 消费，tick 不再重复触发
      const tAfterInline = await runtime.tickHeartbeat();
      expect(tAfterInline.action).toBe("idle");

      // 6) 次日 02:00（处于 Psyber 自设 dnd 01:00–08:00）：普通消息正常落盘为 kind=chat 但 deferredByDnd=true，不立刻唤醒
      clock.jumpToWallClock(2026, 11, 30, 2, 0, 0);
      const dndMsg1 = await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "睡醒了回我一声" }),
      });
      expect(dndMsg1.status).toBe(202);
      const dndJson1 = (await dndMsg1.json()) as {
        deliveredAs: string;
        deferredByDnd?: boolean;
        turnId: string | null;
        message: { kind: string };
      };
      expect(dndJson1.deliveredAs).toBe("chat");
      expect(dndJson1.deferredByDnd).toBe(true);
      expect(dndJson1.turnId).toBeNull();
      expect(dndJson1.message.kind).toBe("chat");

      // 02:15 仍在 dnd 内，tick 不提前释放
      clock.jumpToWallClock(2026, 11, 30, 2, 15, 0);
      const stillInDnd = await runtime.tickHeartbeat();
      expect(stillInDnd.action).toBe("idle");

      // 7) 08:00 走出 dnd 时段：自动合并唤醒回复（不扣每日额度！）
      mockModel.queueStream(() => [{ type: "text_delta", delta: "刚醒，看到你凌晨留的消息啦。" }]);
      clock.jumpToWallClock(2026, 11, 30, 8, 0, 0);
      const released = await runtime.tickHeartbeat();
      expect(released.action).toBe("dnd_release");
      if (released.action === "dnd_release") {
        expect(released.count).toBe(1);
      }

      // 验证次日额度仍为 0/1（出勿扰回消息未扣额度）
      const getAfterRelease = await runtime.app.request("/api/v1/settings", {
        method: "GET",
        headers,
      });
      const snap2 = (await getAfterRelease.json()) as {
        residentSchedule: { budget: { used: number; limit: number }; dndPendingCount: number };
      };
      expect(snap2.residentSchedule.budget.used).toBe(0);
      expect(snap2.residentSchedule.dndPendingCount).toBe(0);

      // 8) 再次进入 02:00 dnd：编辑暂缓消息仍受 dnd 拦截，而 urgent=true 穿透立刻唤醒
      clock.jumpToWallClock(2026, 12, 1, 2, 0, 0);
      const dndMsg2 = await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "凌晨再留一句" }),
      });
      expect(dndMsg2.status).toBe(202);
      const dndJson2 = (await dndMsg2.json()) as {
        deferredByDnd?: boolean;
        message: { id: string };
      };
      expect(dndJson2.deferredByDnd).toBe(true);

      // 编辑这条暂缓消息不应绕过 dnd 唤醒 Psyber
      const editDuringDnd = await runtime.app.request(
        `/api/v1/chat/messages/${dndJson2.message.id}/edit`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ content: "凌晨再留一句（改了下错别字）" }),
        },
      );
      expect(editDuringDnd.status).toBe(202);
      const editJson = (await editDuringDnd.json()) as {
        deferredByDnd?: boolean;
        turnId: string | null;
      };
      expect(editJson.deferredByDnd).toBe(true);
      expect(editJson.turnId).toBeNull();

      // 8b) 出勿扰唤醒若模型报错，不提前清空 dndPending，下一次 tick 可安全补回
      clock.jumpToWallClock(2026, 12, 1, 8, 0, 0);
      mockModel.queueStream(() => [
        { type: "error", code: "PROVIDER_ERROR", message: "503", retryable: true },
      ]);
      mockModel.queueStream(() => [
        { type: "error", code: "PROVIDER_ERROR", message: "503", retryable: true },
      ]);
      mockModel.queueStream(() => [
        { type: "error", code: "PROVIDER_ERROR", message: "503", retryable: true },
      ]);
      const failedRelease = await runtime.tickHeartbeat();
      expect(failedRelease.action).toBe("idle");
      mockModel.queueStream(() => [{ type: "text_delta", delta: "重试后看到你凌晨改过的消息啦。" }]);
      const retryRelease = await runtime.tickHeartbeat();
      expect(retryRelease.action).toBe("dnd_release");

      // 9) 再次进入 02:00 dnd，发 urgent=true（命中 except: { urgent: true }）-> 立刻唤醒回复
      mockModel.queueStream(() => [{ type: "text_delta", delta: "怎么啦，看到你标急了我立刻醒了。" }]);
      clock.jumpToWallClock(2026, 12, 2, 2, 0, 0);
      const urgentMsg = await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "有急事找你", urgent: true }),
      });
      expect(urgentMsg.status).toBe(202);
      const urgentJson = (await urgentMsg.json()) as {
        deferredByDnd?: boolean;
        turnId: string | null;
      };
      expect(urgentJson.deferredByDnd).toBeUndefined();
      expect(urgentJson.turnId).not.toBeNull();
      await runtime.engine.waitForTurnIdle();
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("回归：跨零点 daily 宽容期、重叠 dnd 按 blockedEndsAtMs 释放", () => {
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 10, 29, 15, 0, 0), tz); // 2026-11-29 23:00
    const sched = parseResidentSchedule(
      {
        daily: [{ at: "23:55", note: "睡前打卡" }],
        dnd: [
          { when: { time: { from: "01:00", to: "07:00" } }, note: "阻塞勿扰" },
          {
            when: { time: { from: "01:00", to: "10:00" } },
            except: { urgent: false },
            note: "放行规则不应拖延释放",
          },
        ],
      },
      clock.now(),
      tz,
    );
    const record = { schedule: sched, why: "回归测试", updatedAt: clock.now() };

    // 跨零点至次日 00:05：23:55 仍在 60 分钟宽容期内，应能命中
    clock.jumpToWallClock(2026, 11, 30, 0, 5, 0);
    const dueCrossMidnight = findPendingDue(record, {}, clock.now(), tz, null);
    expect(dueCrossMidnight.length).toBe(1);
    expect(dueCrossMidnight[0]!.key).toBe("daily:23:55:2026-11-29");

    // 06:30：blockedEndsAtMs 应为 07:00（而非放行规则的 10:00）
    clock.jumpToWallClock(2026, 11, 30, 6, 30, 0);
    const evalOverlap = evaluateDnd(sched, clock.now(), tz);
    expect(evalOverlap.blocked).toBe(true);
    expect(
      computeNextScheduleDelayMs(
        record,
        {},
        { sinceMs: clock.now(), count: 1, latestEventId: "e1" },
        clock.now(),
        tz,
      ),
    ).toBe(30 * 60_000);

    // 07:00：阻塞规则结束，虽然放行规则到 10:00，但 blocked=false 应立刻释放（delayMs=0）
    clock.jumpToWallClock(2026, 11, 30, 7, 0, 0);
    const evalAfterBlock = evaluateDnd(sched, clock.now(), tz);
    expect(evalAfterBlock.inDnd).toBe(true);
    expect(evalAfterBlock.blocked).toBe(false);
    expect(
      computeNextScheduleDelayMs(
        record,
        {},
        { sinceMs: clock.now(), count: 1, latestEventId: "e1" },
        clock.now(),
        tz,
      ),
    ).toBe(0);
  });
});
