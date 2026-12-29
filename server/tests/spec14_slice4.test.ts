import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Clock } from "../src/core/clock.ts";
import {
  DEFAULT_PERCEPTION_CONFIG,
  loadOrCreateConfig,
  mergePerceptionConfig,
  type PsyberConfig,
} from "../src/core/config.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { formatScheduleView } from "../src/extensions/schedule.ts";
import {
  ResidentScheduleStore,
  evaluateMatchingTriggers,
  parseResidentSchedule,
} from "../src/mood/schedule.ts";
import { Hono } from "hono";
import { registerAdminRoutes } from "../src/api/admin_routes.ts";
import {
  CURSOR_HABIT_CLEARED_AT,
  CURSOR_HABIT_PROFILE,
  CURSOR_HABIT_STATE,
  computeHabitProfile,
  evaluateHabitDeviation,
  isHabitQuietPaused,
  toLogicalDayAndMin,
} from "../src/perception/habit_profile.ts";
import { PerceptionHub } from "../src/perception/hub.ts";
import { EventStore } from "../src/store/events.ts";

class TestClock implements Clock {
  readonly timeZone = TZ;
  constructor(private currentMs: number) {}
  now(): number {
    return this.currentMs;
  }
  set(ms: number): void {
    this.currentMs = ms;
  }
}

const TZ = "Asia/Shanghai";

function tsCN(ymd: string, hhmm: string): number {
  return new Date(`${ymd}T${hhmm}:00+08:00`).getTime();
}

async function setupEnv(initialMs: number, perceptionPatch?: Partial<PsyberConfig["perception"]>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-spec14-s4-"));
  const db = openDatabase(path.join(dir, "psyber.db"));
  runMigrations(db, initialMs);
  const clock = new TestClock(initialMs);
  const events = new EventStore(db, clock);
  const baseCfg = await loadOrCreateConfig(dir, initialMs);
  let cfg: PsyberConfig = {
    ...baseCfg,
    timezone: TZ,
    perception: mergePerceptionConfig(DEFAULT_PERCEPTION_CONFIG, perceptionPatch as any),
  };
  const emitted: any[] = [];
  const hub = new PerceptionHub({
    db,
    dataDir: dir,
    clock,
    cursors: events,
    getConfig: () => cfg,
    onSignals: (sigs) => {
      emitted.push(...sigs);
    },
  });

  let seq = 1;
  const insertEvent = (opts: { role: string; kind: string; at: number; content?: string }) => {
    const id = `ev_${String(seq).padStart(6, "0")}`;
    db.query(
      `INSERT INTO events (id, seq, session_id, status, role, kind, source, fonds, content, created_at)
       VALUES (?, ?, 's1', 'active', ?, ?, 'live', '', ?, ?)`,
    ).run(id, seq, opts.role, opts.kind, opts.content ?? "x", opts.at);
    seq += 1;
  };

  const insertDeskEvent = (eventType: string, at: number) => {
    const id = `pe_${String(seq).padStart(6, "0")}`;
    db.query(
      `INSERT INTO perception_events (id, domain, event_type, summary, payload, source, created_at)
       VALUES (?, 'desk', ?, 'desk', '{}', 'client:macos', ?)`,
    ).run(id, eventType, at);
    seq += 1;
  };

  return {
    dir,
    db,
    events,
    clock,
    hub,
    emitted,
    setConfig: (next: PsyberConfig) => {
      cfg = next;
    },
    getConfig: () => cfg,
    insertEvent,
    insertDeskEvent,
    cleanup: async () => {
      hub.stop();
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

describe("Spec 14 Slice 4: User Habit 0-Token 基线、隐私边界与 habit.* 相对触发器", () => {
  test("1. 配置默认值、窗口范围钳制与强绑定 perception.enabled 隐私闸门", async () => {
    expect(DEFAULT_PERCEPTION_CONFIG.habit).toEqual({
      enabled: false,
      workdayWindowDays: 21,
      offdayWindowDays: 56,
    });
    const clamped = mergePerceptionConfig(DEFAULT_PERCEPTION_CONFIG, {
      enabled: true,
      habit: { enabled: true, workdayWindowDays: 5, offdayWindowDays: 200 },
    });
    expect(clamped.habit.workdayWindowDays).toBe(14);
    expect(clamped.habit.offdayWindowDays).toBe(90);

    // perception.enabled = false 时即便 habit.enabled = true 也绝不计算、不落盘、不注入
    const env = await setupEnv(tsCN("2026-05-15", "23:30"), {
      enabled: false,
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      expect(env.hub.getHabitProfile()).toBeNull();
      expect(env.hub.getLedger().habitProfile).toBeNull();
      expect(env.hub.getLedger().sources.habit).toBe(false);
      expect(env.events.getCursor(CURSOR_HABIT_PROFILE)).toBeNull();
      expect(await env.hub.notifyUserActive("chat")).toEqual([]);
      expect(await env.hub.tickHabit()).toEqual([]);
      expect(env.hub.renderContextLine({ activeChatRecent: false })).toBeNull();
    } finally {
      await env.cleanup();
    }
  });

  test("2. 双窗口分桶（workday 21d>=7天 / offday 56d>=5天）与 dataBasis 区分", async () => {
    // 2026-05-20 为周三
    const env = await setupEnv(tsCN("2026-05-20", "12:00"), {
      enabled: true,
      ambient: { enabled: true, region: "CN", autoSyncTimezone: false },
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      // 插入 8 个工作日（2026-05-06..05-19 内的普通工作日）
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
      ];
      for (const d of workdays) {
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "09:00") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "21:30") });
      }
      // 插入 6 个周末（跨越 56 天内，其中 4 个早于 21 天，验证 56 天窗口生效）
      const offdays = [
        "2026-04-11",
        "2026-04-12",
        "2026-04-18",
        "2026-04-19",
        "2026-05-16",
        "2026-05-17",
      ];
      for (const d of offdays) {
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "10:30") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "23:00") });
      }

      const profileChatOnly = computeHabitProfile({
        db: env.db,
        nowMs: env.clock.now(),
        timeZone: TZ,
        region: "CN",
        workdayWindowDays: 21,
        offdayWindowDays: 56,
      });
      expect(profileChatOnly.dataBasis).toBe("chat_only");
      expect(profileChatOnly.workday.sampleDays).toBe(8);
      expect(profileChatOnly.workday.confidence).toBe("medium");
      expect(profileChatOnly.workday.activeStartMin?.rangeLabel).toEqual(["09:00", "09:00"]);
      expect(profileChatOnly.workday.activeEndMin?.rangeLabel).toEqual(["21:30", "21:30"]);
      expect(profileChatOnly.workday.peakChatWindows.length).toBeGreaterThan(0);

      expect(profileChatOnly.offday.sampleDays).toBe(6);
      expect(profileChatOnly.offday.confidence).toBe("medium");
      expect(profileChatOnly.offday.activeStartMin?.rangeLabel).toEqual(["10:30", "10:30"]);
      expect(profileChatOnly.offday.activeEndMin?.rangeLabel).toEqual(["23:00", "23:00"]);

      // 插入一条桌面活跃事件后，dataBasis 切换为 desk_and_chat
      env.insertDeskEvent("desk.unlocked", tsCN("2026-05-15", "08:50"));
      const profileWithDesk = computeHabitProfile({
        db: env.db,
        nowMs: env.clock.now(),
        timeZone: TZ,
        region: "CN",
        workdayWindowDays: 21,
        offdayWindowDays: 56,
      });
      expect(profileWithDesk.dataBasis).toBe("desk_and_chat");
    } finally {
      await env.cleanup();
    }
  });

  test("3. 防自我强化偏差：排除主动唤醒（wake / wake_trigger）后 30m 内的首条用户回复", async () => {
    const env = await setupEnv(tsCN("2026-05-20", "12:00"), {
      enabled: true,
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
      ];
      for (const d of workdays) {
        // 07:00 主动唤醒，07:10 用户礼貌回了一句（应被排除出 activeStartMin 与 peakChatWindows）
        env.insertEvent({ role: "assistant", kind: "wake", at: tsCN(d, "07:00") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "07:10") });
        // 真实自主活跃集中在 10:00 与 21:30
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "10:00") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "21:30") });
      }

      const profile = computeHabitProfile({
        db: env.db,
        nowMs: env.clock.now(),
        timeZone: TZ,
        region: "CN",
        workdayWindowDays: 21,
        offdayWindowDays: 56,
      });
      // activeStartMin 应围绕 10:00，而不是被 07:10 拉早
      expect(profile.workday.activeStartMin?.rangeLabel).toEqual(["10:00", "10:00"]);
      // 07:00 不应出现在 peakChatWindows 中
      expect(profile.workday.peakChatWindows.some((w) => w.label.includes("07:00"))).toBe(false);
      expect(profile.workday.peakChatWindows.some((w) => w.label.includes("21:00"))).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  test("4. 本地 04:00 跨零点逻辑日界与 IQR > 180 分钟拒拟合置 null", async () => {
    const crossMidnight = toLogicalDayAndMin(tsCN("2026-05-16", "01:30"), TZ);
    expect(crossMidnight.logicalDay).toBe("2026-05-15");
    expect(crossMidnight.logicalMin).toBe(21 * 60 + 30); // 04:00 起算 21h30m = 1290

    const env = await setupEnv(tsCN("2026-05-20", "12:00"), {
      enabled: true,
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
      ];
      // 开始时间剧烈波动（07:00 与 14:00 交替，IQR = 420 > 180），结束时间稳定在次日 01:00
      workdays.forEach((d, i) => {
        env.insertEvent({
          role: "user",
          kind: "chat",
          at: tsCN(d, i % 2 === 0 ? "07:00" : "14:00"),
        });
        // 次日 01:00 属于 d 这个逻辑日
        const nextDayTs = tsCN(d, "23:00") + 2 * 3600_000;
        env.insertEvent({ role: "user", kind: "chat", at: nextDayTs });
      });

      const profile = computeHabitProfile({
        db: env.db,
        nowMs: env.clock.now(),
        timeZone: TZ,
        region: "CN",
        workdayWindowDays: 21,
        offdayWindowDays: 56,
      });
      expect(profile.workday.activeStartMin).toBeNull();
      expect(profile.workday.activeEndMin).not.toBeNull();
      expect(profile.workday.activeEndMin?.rangeLabel).toEqual(["01:00", "01:00"]);
    } finally {
      await env.cleanup();
    }
  });

  test("5. 中性偏离观察、habit.stay_up_late（每晚限 1 次）与 habit.first_active（每日限 1 次）", async () => {
    // 2026-05-20（周三）23:45，历史工作日通常 22:00 收尾
    const env = await setupEnv(tsCN("2026-05-20", "23:45"), {
      enabled: true,
      desk: { enabled: true, localFallback: false, pollIntervalSec: 60, idleThresholdMin: 5, streakGraceMin: 10 },
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
      ];
      for (const d of workdays) {
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "09:00") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "22:00") });
      }
      // 当日 23:40 有活跃（近 15m 内）
      env.insertEvent({ role: "user", kind: "chat", at: tsCN("2026-05-20", "23:40") });
      await env.hub.ingestDeskSample({ idleSec: 5, locked: false, category: "coding", source: "client:macos" });

      // 首次活跃只触发 1 次
      const firstActiveEvents = env.emitted.filter((e) => e.eventType === "habit.first_active");
      expect(firstActiveEvents.length).toBe(1);
      expect(await env.hub.notifyUserActive("chat")).toEqual([]);

      // <perception> 注入纯客观中性观察句，不假设用户在上班
      const ctxLine = env.hub.renderContextLine({ activeChatRecent: false });
      expect(ctxLine).toContain("节律观察：已晚于平时最后活跃时段约 105 分钟");
      expect(ctxLine).not.toContain("上班");

      // getSituationSignals 导出 habit.stay_up_late 标签
      const sit = env.hub.getSituationSignals({ activeChatRecent: false });
      expect(sit.perceptionTags).toContain("habit.stay_up_late");

      // tickHabit 触发 1 次 habit.stay_up_late，且同一逻辑日内不重复触发
      const lateSigs1 = await env.hub.tickHabit();
      expect(lateSigs1.length).toBe(1);
      expect(lateSigs1[0]!.eventType).toBe("habit.stay_up_late");
      expect(lateSigs1[0]!.minutes).toBe(105);
      expect(lateSigs1[0]!.category).toBe("coding");

      const lateSigs2 = await env.hub.tickHabit();
      expect(lateSigs2.length).toBe(0);

      // 验证 schedule.ts 规则匹配（支持 minMinutes 与 category）
      const schedule = parseResidentSchedule(
        {
          daily: [],
          alarms: [],
          dnd: [],
          triggers: [
            {
              id: "late_coding",
              on: "habit.stay_up_late",
              match: { minMinutes: 90, category: "coding" },
              note: "夜深了还在写代码",
            },
          ],
        },
        env.clock.now(),
        TZ,
      );
      const decisions = evaluateMatchingTriggers({
        record: { schedule, why: "test", updatedAt: env.clock.now() - 1000 },
        firedKeys: {},
        signal: lateSigs1[0]!,
        nowMs: env.clock.now(),
        timeZone: TZ,
      });
      expect(decisions.length).toBe(1);
      expect(decisions[0]!.matched).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  test("6. habit.unusually_quiet 与跨时区 48h / 长时间 out 自动暂停护栏", async () => {
    // 2026-05-20 21:40，历史工作日 21:00-22:00 为高频窗，中点 21:30，今日完全静默
    const env = await setupEnv(tsCN("2026-05-20", "21:40"), {
      enabled: true,
      place: { enabled: true },
      ambient: { enabled: true, region: "CN", autoSyncTimezone: false },
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
      ];
      for (const d of workdays) {
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "09:30") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "21:15") });
      }

      // 场景 A：48 小时内发生跨时区变化 -> 暂停评估
      await env.hub.ingestReport({ sensor: "timezone", value: "Asia/Tokyo" });
      expect(env.hub.renderContextLine({ activeChatRecent: false })).not.toContain("今日暂未见动静");
      expect(await env.hub.tickHabit()).toEqual([]);

      // 清除 ambient 记录，改为场景 B：长时间处于 out（5 小时前进入）-> 暂停评估
      await env.hub.clearLedger("ambient");
      env.clock.set(tsCN("2026-05-20", "16:00"));
      await env.hub.ingestReport({ sensor: "place", value: "out" });
      env.clock.set(tsCN("2026-05-20", "21:40"));
      expect(env.hub.renderContextLine({ activeChatRecent: false })).not.toContain("今日暂未见动静");
      expect(await env.hub.tickHabit()).toEqual([]);

      // 回到 home 后 -> 恢复正常评估并触发 habit.unusually_quiet
      await env.hub.ingestReport({ sensor: "place", value: "home" });
      const ctxLine = env.hub.renderContextLine({ activeChatRecent: false });
      expect(ctxLine).toContain("节律观察：平时此时段常有互动，今日暂未见动静");
      const quietSigs = await env.hub.tickHabit();
      expect(quietSigs.length).toBe(1);
      expect(quietSigs[0]!.eventType).toBe("habit.unusually_quiet");
      expect(quietSigs[0]!.minutes).toBeGreaterThanOrEqual(180);
    } finally {
      await env.cleanup();
    }
  });

  test("7. 账本摘要展示、clearLedger('habit') 一键擦除与 schedule 工具暴露", async () => {
    const env = await setupEnv(tsCN("2026-05-20", "10:00"), {
      enabled: true,
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      await env.hub.notifyUserActive("chat");
      const ledgerBefore = env.hub.getLedger();
      expect(ledgerBefore.sources.habit).toBe(true);
      expect(ledgerBefore.habitProfile).not.toBeNull();
      expect(ledgerBefore.counts.habit).toBe(1);
      expect(env.events.getCursor(CURSOR_HABIT_PROFILE)).toBeTruthy();
      expect(env.events.getCursor(CURSOR_HABIT_STATE)).toBeTruthy();

      // formatScheduleView 暴露 habit 感知源和 3 个 habit.* 事件
      const schedStore = new ResidentScheduleStore(env.events);
      const schedText = formatScheduleView({
        scheduleStore: schedStore,
        getConfig: env.getConfig,
        clock: env.clock,
        onScheduleUpdated: () => {},
      });
      expect(schedText).toContain("habit（作息与互动节律基线）");
      expect(schedText).toContain("habit.stay_up_late");
      expect(schedText).toContain("熬夜/晚睡");
      expect(schedText).toContain("habit.unusually_quiet");
      expect(schedText).toContain("habit.first_active");

      // 一键清除 habit：清空 perception_events(habit) + task_cursors 缓存与冷却
      const cleared = await env.hub.clearLedger("habit");
      expect(cleared.deletedCount).toBe(1);
      expect(env.events.getCursor(CURSOR_HABIT_PROFILE)).toBe("");
      expect(env.events.getCursor(CURSOR_HABIT_STATE)).toBe("");

      // 冷却被重置后，当日可重新触发 habit.first_active
      const reTriggered = await env.hub.notifyUserActive("chat");
      expect(reTriggered.length).toBe(1);
      expect(reTriggered[0]!.eventType).toBe("habit.first_active");
    } finally {
      await env.cleanup();
    }
  });

  test("8. 回归：静默唤醒（[SILENT]）与 wake_trigger 不误排除用户随后主动消息", async () => {
    const env = await setupEnv(tsCN("2026-05-20", "12:00"), {
      enabled: true,
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
      ];
      for (const d of workdays) {
        // 08:00 仅发生静默唤醒（含 wake_trigger 与 [SILENT] 助手事件），08:10 用户主动开口不应被排除
        env.insertEvent({ role: "user", kind: "wake_trigger", at: tsCN(d, "08:00"), content: "heartbeat" });
        env.insertEvent({ role: "assistant", kind: "wake", at: tsCN(d, "08:00"), content: "[SILENT]" });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "08:10"), content: "早" });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "21:30"), content: "晚" });
      }
      const profileSilent = computeHabitProfile({
        db: env.db,
        nowMs: env.clock.now(),
        timeZone: TZ,
        region: "CN",
        workdayWindowDays: 21,
        offdayWindowDays: 56,
      });
      expect(profileSilent.workday.activeStartMin?.rangeLabel).toEqual(["08:10", "08:10"]);
      expect(profileSilent.workday.peakChatWindows.some((w) => w.label.includes("08:00"))).toBe(true);

      // 若 07:50 有真实可见的 wake 消息，则 08:10 才是被唤醒引出的首条回复，仍应被排除
      for (const d of workdays) {
        env.insertEvent({ role: "assistant", kind: "wake", at: tsCN(d, "07:50"), content: "早上好呀" });
      }
      const profileVisible = computeHabitProfile({
        db: env.db,
        nowMs: env.clock.now(),
        timeZone: TZ,
        region: "CN",
        workdayWindowDays: 21,
        offdayWindowDays: 56,
      });
      expect(profileVisible.workday.activeStartMin?.rangeLabel).toEqual(["21:30", "21:30"]);
      expect(profileVisible.workday.peakChatWindows.some((w) => w.label.includes("08:00"))).toBe(false);
    } finally {
      await env.cleanup();
    }
  });

  test("9. 回归：自定义更高 match.minMinutes 可命中且同日不双响、quiet<180m 不打标、出远门判陈旧", async () => {
    const env = await setupEnv(tsCN("2026-05-20", "23:00"), {
      enabled: true,
      place: { enabled: true },
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
      ];
      for (const d of workdays) {
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "09:00") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "22:00") });
      }

      // (a) habit.stay_up_late：23:00（+60m）发非 ephemeral 账本信号；23:55 -> 00:00（+120m）发 ephemeral 信号命中 minMinutes:120
      env.insertEvent({ role: "user", kind: "chat", at: tsCN("2026-05-20", "22:55") });
      const late60 = await env.hub.tickHabit();
      expect(late60.length).toBe(1);
      expect(late60[0]!.ephemeral).toBeUndefined();
      expect(late60[0]!.minutes).toBe(60);

      // 同一时刻重复调用不刷屏
      expect(await env.hub.tickHabit()).toEqual([]);

      const schedule = parseResidentSchedule(
        {
          daily: [],
          alarms: [],
          dnd: [],
          triggers: [
            { id: "late_60", on: "habit.stay_up_late", match: { minMinutes: 60 }, cooldownMin: 30, note: "晚60" },
            { id: "late_120", on: "habit.stay_up_late", match: { minMinutes: 120 }, cooldownMin: 30, note: "晚120" },
            { id: "quiet_240", on: "habit.unusually_quiet", match: { minMinutes: 240 }, cooldownMin: 30, note: "静240" },
          ],
        },
        env.clock.now(),
        TZ,
      );
      const record = { schedule, why: "test", updatedAt: env.clock.now() - 1000 };
      const dec60 = evaluateMatchingTriggers({
        record,
        firedKeys: {},
        signal: late60[0]!,
        nowMs: env.clock.now(),
        timeZone: TZ,
      });
      expect(dec60.find((d) => d.rule.id === "late_60")?.matched).toBe(true);
      expect(dec60.find((d) => d.rule.id === "late_120")?.matched).toBe(false);

      // 推进至次日 00:00（仍属 2026-05-20 逻辑日，+120m）
      env.clock.set(tsCN("2026-05-21", "00:00"));
      env.insertEvent({ role: "user", kind: "chat", at: tsCN("2026-05-20", "23:55") });
      const late120 = await env.hub.tickHabit();
      expect(late120.length).toBe(1);
      expect(late120[0]!.ephemeral).toBe(true);
      expect(late120[0]!.minutes).toBe(120);
      // 账本中 habit.stay_up_late 仍只有 1 条记录
      expect(env.hub.getLedger().counts.habit).toBe(1);

      const dec120 = evaluateMatchingTriggers({
        record,
        firedKeys: { "trigger:late_60": tsCN("2026-05-20", "23:00") },
        signal: late120[0]!,
        nowMs: env.clock.now(),
        timeZone: TZ,
      });
      expect(dec120.find((d) => d.rule.id === "late_60")?.matched).toBe(false);
      expect(dec120.find((d) => d.rule.id === "late_60")?.skipReason).toBe("habit_once_per_logical_day");
      expect(dec120.find((d) => d.rule.id === "late_120")?.matched).toBe(true);

      // (b) habit.unusually_quiet：quietMin < 180 时不打标也不输出观察句
      const envQ = await setupEnv(tsCN("2026-05-20", "04:40"), {
        enabled: true,
        place: { enabled: true },
        habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
      });
      try {
        for (const d of workdays) {
          envQ.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "04:15") });
          envQ.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "05:15") });
          envQ.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "21:15") });
        }
        // 上次聊天在 02:30（静默仅 130m < 180m）；05:00 已过 04:00–06:00 窗口中点
        envQ.clock.set(tsCN("2026-05-20", "05:00"));
        envQ.insertEvent({ role: "user", kind: "chat", at: tsCN("2026-05-20", "02:30") });
        const devShort = evaluateHabitDeviation({
          profile: envQ.hub.getHabitProfile()!,
          db: envQ.db,
          snapshot: envQ.hub.getSnapshot(),
          nowMs: envQ.clock.now(),
          timeZone: TZ,
          region: "CN",
        });
        expect(devShort.unusuallyQuietWindow).toBeNull();
        expect(devShort.observationLine).toBeNull();

        // 模拟 quiet_240：推进到 05:30（静默 180m）首报非 ephemeral，再到 06:30（240m）补发 ephemeral
        envQ.clock.set(tsCN("2026-05-20", "05:30"));
        const q180 = await envQ.hub.tickHabit();
        expect(q180.length).toBe(1);
        expect(q180[0]!.eventType).toBe("habit.unusually_quiet");
        expect(q180[0]!.ephemeral).toBeUndefined();
        expect(q180[0]!.minutes).toBe(180);

        envQ.clock.set(tsCN("2026-05-20", "06:30"));
        const q240 = await envQ.hub.tickHabit();
        expect(q240.length).toBe(1);
        expect(q240[0]!.eventType).toBe("habit.unusually_quiet");
        expect(q240[0]!.ephemeral).toBe(true);
        expect(q240[0]!.minutes).toBe(240);
        // quietMin >= 240 命中触发器；同窗 180m 内 cooldownMin 即使设为 30m 也不双醒
        const qDec = evaluateMatchingTriggers({
          record,
          firedKeys: {},
          signal: q240[0]!,
          nowMs: envQ.clock.now(),
          timeZone: TZ,
        });
        expect(qDec.find((d) => d.rule.id === "quiet_240")?.matched).toBe(true);
        const qRepeat = evaluateMatchingTriggers({
          record,
          firedKeys: { "trigger:quiet_240": tsCN("2026-05-20", "06:00") },
          signal: q240[0]!,
          nowMs: envQ.clock.now(),
          timeZone: TZ,
        });
        expect(qRepeat.find((d) => d.rule.id === "quiet_240")?.matched).toBe(false);
        expect(qRepeat.find((d) => d.rule.id === "quiet_240")?.skipReason).toBe("cooldown");

        // 长时间 out 时 isHabitQuietPaused 返回 true
        envQ.clock.set(tsCN("2026-05-20", "02:00"));
        await envQ.hub.ingestReport({ sensor: "place", value: "out" });
        envQ.clock.set(tsCN("2026-05-20", "06:30"));
        expect(isHabitQuietPaused(envQ.hub.getSnapshot(), envQ.clock.now())).toBe(true);
      } finally {
        await envQ.cleanup();
      }
    } finally {
      await env.cleanup();
    }
  });

  test("10. 回归：clearLedger('habit') 写入清除水位后立刻 getLedger() 不重生旧基线", async () => {
    const env = await setupEnv(tsCN("2026-05-20", "12:00"), {
      enabled: true,
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
      ];
      for (const d of workdays) {
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "09:00") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "21:30") });
      }
      expect(env.hub.getLedger().habitProfile?.workday.sampleDays).toBe(8);

      await env.hub.clearLedger("habit");
      const clearedAtRaw = env.events.getCursor(CURSOR_HABIT_CLEARED_AT);
      expect(Number(clearedAtRaw)).toBe(tsCN("2026-05-20", "12:00"));

      // 立刻重新查询账本：旧历史不应被立刻重算回来，画像缓存保持为空
      const afterClear = env.hub.getLedger();
      expect(afterClear.habitProfile?.workday.sampleDays).toBe(0);
      expect(afterClear.habitProfile?.workday.confidence).toBe("insufficient");
      expect(afterClear.habitProfile?.workday.activeStartMin).toBeNull();
      expect(afterClear.habitProfile?.workday.peakChatWindows).toEqual([]);
      expect(env.events.getCursor(CURSOR_HABIT_PROFILE)).toBe("");

      // 清除之后的新天数正常从 0 开始累计（不含清除前的 8 天）
      env.insertEvent({ role: "user", kind: "chat", at: tsCN("2026-05-20", "14:00") });
      env.clock.set(tsCN("2026-05-21", "12:00"));
      const afterNewDay = env.hub.getLedger();
      expect(afterNewDay.habitProfile?.workday.sampleDays).toBe(1);
      expect(env.events.getCursor(CURSOR_HABIT_PROFILE)).toBeTruthy();
    } finally {
      await env.cleanup();
    }
  });

  test("11. HTTP 路由：PATCH /api/v1/settings 校验 perception.habit 与 GET/DELETE ledger/habit", async () => {
    const env = await setupEnv(tsCN("2026-05-20", "12:00"), {
      enabled: true,
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
      ];
      for (const d of workdays) {
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "09:00") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "21:30") });
      }
      const app = new Hono();
      registerAdminRoutes(app, {
        version: "0.1.0-test",
        clock: env.clock,
        getConfig: env.getConfig,
        events: env.events,
        dataDir: env.dir,
        perception: env.hub,
      } as any);

      // 非法范围 / 类型返回 400
      const badRange = await app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ perception: { habit: { workdayWindowDays: 7 } } }),
      });
      expect(badRange.status).toBe(400);

      const badType = await app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ perception: { habit: { enabled: "yes" } } }),
      });
      expect(badType.status).toBe(400);

      const badOffday = await app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ perception: { habit: { offdayWindowDays: 120 } } }),
      });
      expect(badOffday.status).toBe(400);

      // 合法配置更新返回 200
      const okPatch = await app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          perception: { habit: { enabled: true, workdayWindowDays: 28, offdayWindowDays: 63 } },
        }),
      });
      expect(okPatch.status).toBe(200);
      expect(env.getConfig().perception?.habit).toEqual({
        enabled: true,
        workdayWindowDays: 28,
        offdayWindowDays: 63,
      });

      // GET ledger 返回 habitProfile
      const getRes = await app.request("/api/v1/perception/ledger");
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as any;
      expect(getJson.habitProfile.workday.sampleDays).toBe(8);

      // DELETE ledger/habit 返回 200 且立刻再 GET 不重生旧基线
      const delRes = await app.request("/api/v1/perception/ledger/habit", { method: "DELETE" });
      expect(delRes.status).toBe(200);
      const delJson = (await delRes.json()) as any;
      expect(delJson.ok).toBe(true);
      expect(delJson.scope).toBe("habit");

      const getAfter = (await (await app.request("/api/v1/perception/ledger")).json()) as any;
      expect(getAfter.habitProfile.workday.sampleDays).toBe(0);

      // 重新产生当日冷却后调用 POST /recompute：恢复历史 8 天基线、清掉清除水位、且保留当日触发冷却
      await env.hub.notifyUserActive("chat");
      const stateBeforeRecompute = env.events.getCursor(CURSOR_HABIT_STATE);
      expect(stateBeforeRecompute).toContain("2026-05-20");

      const recomputeRes = await app.request("/api/v1/perception/ledger/habit/recompute", {
        method: "POST",
      });
      expect(recomputeRes.status).toBe(200);
      const recomputeJson = (await recomputeRes.json()) as any;
      expect(recomputeJson.ok).toBe(true);
      expect(recomputeJson.habitProfile.workday.sampleDays).toBe(8);
      expect(env.events.getCursor(CURSOR_HABIT_CLEARED_AT)).toBe("");
      expect(env.events.getCursor(CURSOR_HABIT_PROFILE)).toBeTruthy();
      expect(env.events.getCursor(CURSOR_HABIT_STATE)).toBe(stateBeforeRecompute);

      // 关闭 habit 后调 recompute 返回 403 SOURCE_DISABLED
      env.setConfig({
        ...env.getConfig(),
        perception: {
          ...env.getConfig().perception!,
          habit: { ...env.getConfig().perception!.habit!, enabled: false },
        },
      });
      const disabledRecompute = await app.request("/api/v1/perception/ledger/habit/recompute", {
        method: "POST",
      });
      expect(disabledRecompute.status).toBe(403);

      // 重新开启 habit 后清空，再关闭总开关 perception.enabled：recompute 必须返 403 且保留清除水位
      env.setConfig({
        ...env.getConfig(),
        perception: {
          ...env.getConfig().perception!,
          habit: { ...env.getConfig().perception!.habit!, enabled: true },
        },
      });
      const delAgain = await app.request("/api/v1/perception/ledger/habit", { method: "DELETE" });
      expect(delAgain.status).toBe(200);
      const clearedAtBeforeDisabled = env.events.getCursor(CURSOR_HABIT_CLEARED_AT);
      expect(clearedAtBeforeDisabled).toBeTruthy();

      env.setConfig({
        ...env.getConfig(),
        perception: {
          ...env.getConfig().perception!,
          enabled: false,
          habit: { ...env.getConfig().perception!.habit!, enabled: true },
        },
      });
      const masterDisabledRecompute = await app.request(
        "/api/v1/perception/ledger/habit/recompute",
        { method: "POST" },
      );
      expect(masterDisabledRecompute.status).toBe(403);
      expect(env.events.getCursor(CURSOR_HABIT_CLEARED_AT)).toBe(clearedAtBeforeDisabled);
    } finally {
      await env.cleanup();
    }
  });

  test("12. 优化回归：全天高频用户改用 3h 滑动窗口+突出度筛选抓真高峰，且 desk.locked 仅补齐 activeEndMin", async () => {
    const env = await setupEnv(tsCN("2026-05-20", "12:00"), {
      enabled: true,
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
        "2026-05-18",
        "2026-05-19",
      ];
      // 模拟全天 12 小时（09:00..21:00）都在聊，且 18:00–21:00 为最稳真高峰（10/10 天）
      // 其余小时约 6/10 天命中；若按旧算法从 09:00 左端硬切会劈开 18:00–21:00 并误报白天段
      workdays.forEach((d, idx) => {
        for (let h = 9; h <= 17; h++) {
          if ((idx + h) % 10 < 6) {
            env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, `${String(h).padStart(2, "0")}:15`) });
          }
        }
        // 真高峰 18:00, 19:00, 20:00（10/10 天命中）
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "18:10") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "19:10") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "20:10") });
        // 晚间仅在 22:30 有 desk.locked，应补齐 activeEndMin；早晨 07:30 如有 desk.locked 不得拉早 activeStartMin
        env.insertDeskEvent("desk.locked", tsCN(d, "22:30"));
        env.insertDeskEvent("desk.locked", tsCN(d, "07:30"));
        // 长时间 idle 后才自动锁屏（previousValue='idle'）的 desk.locked 不得拉晚 activeEndMin
        env.db
          .query(
            `INSERT INTO perception_events (id, domain, event_type, summary, payload, source, created_at)
             VALUES (?, 'desk', 'desk.locked', 'desk', '{"previousValue":"idle"}', 'client:macos', ?)`,
          )
          .run(`pe_idle_lock_${idx}`, tsCN(d, "23:45"));
      });
      // 空白日（无任何聊天或主动桌面事件，仅一条 desk.locked）不得混入 sampleDays 或稀释高峰命中率
      env.insertDeskEvent("desk.locked", tsCN("2026-05-05", "23:10"));

      const profile = computeHabitProfile({
        db: env.db,
        nowMs: env.clock.now(),
        timeZone: TZ,
        region: "CN",
        workdayWindowDays: 21,
        offdayWindowDays: 56,
      });
      expect(profile.workday.sampleDays).toBe(10);
      // peakChatWindows 应精准锁定 18:00–21:00，不把 09:00–12:00 / 12:00–15:00 平原段误标为高峰
      expect(profile.workday.peakChatWindows.map((w) => w.label)).toEqual(["18:00–21:00"]);
      expect(profile.workday.peakChatWindows[0]!.hitRatio).toBe(1);
      // desk.locked 补齐收尾至 22:30（排除 23:45 idle 自动锁屏），且不污染开始时间（不会变成 07:30）
      expect(profile.workday.activeEndMin?.rangeLabel).toEqual(["22:30", "22:30"]);
      expect(profile.workday.activeStartMin).not.toBeNull();
      expect(profile.workday.activeStartMin!.medianMin).toBeGreaterThanOrEqual(5 * 60); // >= 09:00

      // 若全窗口内没有任何活跃日、仅存在空白日 desk.locked，应保持 chat_only 且 sampleDays === 0
      const lockedOnlyEnv = await setupEnv(tsCN("2026-05-20", "12:00"), {
        enabled: true,
        habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
      });
      try {
        lockedOnlyEnv.insertDeskEvent("desk.locked", tsCN("2026-05-19", "23:10"));
        const lockedOnlyProfile = computeHabitProfile({
          db: lockedOnlyEnv.db,
          nowMs: lockedOnlyEnv.clock.now(),
          timeZone: TZ,
          region: "CN",
          workdayWindowDays: 21,
          offdayWindowDays: 56,
        });
        expect(lockedOnlyProfile.workday.sampleDays).toBe(0);
        expect(lockedOnlyProfile.dataBasis).toBe("chat_only");
      } finally {
        await lockedOnlyEnv.cleanup();
      }
    } finally {
      await env.cleanup();
    }
  });

  test("13. 回归：当日早间已活跃、晚间高频窗连续静默满 180 分钟仍触发 habit.unusually_quiet，未满 180 分钟不触发", async () => {
    const env = await setupEnv(tsCN("2026-05-20", "21:40"), {
      enabled: true,
      habit: { enabled: true, workdayWindowDays: 21, offdayWindowDays: 56 },
    });
    try {
      const workdays = [
        "2026-05-06",
        "2026-05-07",
        "2026-05-08",
        "2026-05-11",
        "2026-05-12",
        "2026-05-13",
        "2026-05-14",
        "2026-05-15",
      ];
      for (const d of workdays) {
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "08:30") });
        env.insertEvent({ role: "user", kind: "chat", at: tsCN(d, "21:15") });
      }

      // 当日早间 08:30 与下午 18:00 均有活跃（距 21:40 已静默 220m >= 180m）
      env.insertEvent({ role: "user", kind: "chat", at: tsCN("2026-05-20", "08:30") });
      env.insertEvent({ role: "user", kind: "chat", at: tsCN("2026-05-20", "18:00") });

      const ctxLine = env.hub.renderContextLine({ activeChatRecent: false });
      expect(ctxLine).toContain("节律观察：平时此时段常有互动，已持续静默约 220 分钟");
      expect(ctxLine).not.toContain("今日暂未见动静");

      const sigs = await env.hub.tickHabit();
      expect(sigs.length).toBe(1);
      expect(sigs[0]!.eventType).toBe("habit.unusually_quiet");
      expect(sigs[0]!.minutes).toBe(220);

      // 若 20:00 有过活跃（距 21:40 仅 100m < 180m），则不触发
      env.insertEvent({ role: "user", kind: "chat", at: tsCN("2026-05-20", "20:00") });
      const devRecent = evaluateHabitDeviation({
        profile: env.hub.getHabitProfile()!,
        db: env.db,
        snapshot: env.hub.getSnapshot(),
        nowMs: env.clock.now(),
        timeZone: TZ,
        region: "CN",
      });
      expect(devRecent.unusuallyQuietWindow).toBeNull();
      expect(devRecent.observationLine).toBeNull();
    } finally {
      await env.cleanup();
    }
  });
});
