import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { saveConfig } from "../src/core/config.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import { getSleepWindowEndMs } from "../src/mood/circadian.ts";
import {
  PENDING_NOTIFICATION_RETRY_BACKOFF_MS,
  PENDING_TRIGGER_RETRY_BACKOFF_MS,
  computeNextScheduleDelayMs,
  evaluateMatchingTriggers,
  parseResidentSchedule,
  triggerFiredKey,
  type ResidentScheduleRecord,
} from "../src/mood/schedule.ts";
import type { NotificationPayload } from "../src/notifications/hub.ts";
import { areTimeZonesEquivalent } from "../src/perception/ambient.ts";
import {
  classifyDeskApp,
  isPsyberSelfApp,
  isSystemIgnoredDeskApp,
  parseMacFrontAppName,
  parseMacIdleSeconds,
  parseMacScreenLocked,
} from "../src/perception/desk_mac.ts";
import type { DeskSample, WeatherSnapshot } from "../src/perception/types.ts";
import {
  detectWeatherChanges,
  fetchOpenMeteoWeather,
  geocodeWeatherCity,
} from "../src/perception/weather.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

describe("伴生余光感知与 Psyber 自主条件触发器（schedule.triggers）", () => {
  test("macOS 桌面解析器、应用分类与天气剧变边沿检测", () => {
    expect(parseMacIdleSeconds(`  | | "HIDIdleTime" = 42350000000\n`)).toBe(42);
    expect(parseMacScreenLocked(`"CGSSessionScreenIsLocked" = Yes`)).toBe(true);
    expect(parseMacScreenLocked(`"CGSSessionScreenIsLocked" = No`, "Cursor")).toBe(false);
    expect(parseMacScreenLocked(``, "loginwindow")).toBe(true);
    expect(parseMacFrontAppName(`"LSDisplayName"="Cursor"\n`)).toBe("Cursor");

    expect(classifyDeskApp("Cursor")).toBe("coding");
    expect(classifyDeskApp("Zoom.us")).toBe("meeting");
    expect(classifyDeskApp("Safari")).toBe("browser");
    expect(classifyDeskApp("Obsidian")).toBe("writing");
    expect(classifyDeskApp("Psyber")).toBe("chat");
    expect(isPsyberSelfApp("Psyber")).toBe(true);
    expect(isPsyberSelfApp("Cursor")).toBe(false);

    const baseWeather: WeatherSnapshot = {
      locationLabel: "上海",
      temperatureC: 22,
      apparentTempC: 22,
      weatherCode: 0,
      conditionLabel: "晴",
      conditionGroup: "clear",
      windSpeedKmh: 12,
      precipitationMm: 0,
      tempDelta24hC: 0,
      lastChanges: [],
      updatedAt: 1000,
    };
    const steadyWeather: WeatherSnapshot = { ...baseWeather, temperatureC: 23, updatedAt: 2000 };
    expect(detectWeatherChanges(baseWeather, steadyWeather, 6)).toEqual([]);

    const rainyDrop: WeatherSnapshot = {
      ...baseWeather,
      temperatureC: 14,
      weatherCode: 63,
      conditionLabel: "雨",
      conditionGroup: "rain",
      tempDelta24hC: -8,
      updatedAt: 3000,
    };
    expect(detectWeatherChanges(baseWeather, rainyDrop, 6)).toEqual(["rain", "temp_drop"]);
  });

  test("schedule.triggers 严格校验与纯确定性匹配（冷却、时段、once、fromBusyMin、主类别）", () => {
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 10, 29, 11, 0, 0), tz); // 19:00

    // 非法输入均拒绝
    expect(() =>
      parseResidentSchedule(
        { triggers: [{ on: "desk.active_streak", note: "缺 minMinutes" }] },
        clock.now(),
        tz,
      ),
    ).toThrow();
    expect(() =>
      parseResidentSchedule(
        { triggers: [{ on: "place.entered", cooldownMin: 10, note: "冷却太短" }] },
        clock.now(),
        tz,
      ),
    ).toThrow();
    expect(() =>
      parseResidentSchedule(
        { triggers: [{ on: "invalid.event", note: "不支持的事件" }] },
        clock.now(),
        tz,
      ),
    ).toThrow();

    const sched = parseResidentSchedule(
      {
        triggers: [
          {
            id: "home-once",
            on: "place.entered",
            match: { value: "home" },
            between: { from: "18:00", to: "23:30" },
            once: true,
            note: "今晚到家叫醒我",
          },
          {
            id: "code-3h",
            on: "desk.active_streak",
            match: { minMinutes: 180, category: "coding" },
            cooldownMin: 240,
            note: "连续写代码满 3 小时",
          },
          {
            id: "lock-after-busy",
            on: "desk.locked",
            match: { fromBusyMin: 45 },
            cooldownMin: 120,
            note: "忙完一阵刚锁屏",
          },
          {
            id: "rain-alert",
            on: "weather.changed",
            match: { weatherKinds: ["rain", "storm", "temp_drop"] },
            cooldownMin: 360,
            note: "外面变天了",
          },
        ],
      },
      clock.now(),
      tz,
    );
    const record: ResidentScheduleRecord = { schedule: sched, why: "自己定的条件", updatedAt: clock.now() };

    // 1) 到家命中
    const homeHit = evaluateMatchingTriggers({
      record,
      firedKeys: {},
      signal: { eventType: "place.entered", summary: "到达「在家」", value: "home", at: clock.now() },
      nowMs: clock.now(),
      timeZone: tz,
    });
    expect(homeHit[0]!.matched).toBe(true);

    // once 触发过一次后不再匹配
    const homeAgain = evaluateMatchingTriggers({
      record,
      firedKeys: { [triggerFiredKey("home-once")]: clock.now() },
      signal: { eventType: "place.entered", summary: "到达「在家」", value: "home", at: clock.now() + 7_200_000 },
      nowMs: clock.now() + 7_200_000,
      timeZone: tz,
    });
    expect(homeAgain[0]!.matched).toBe(false);
    expect(homeAgain[0]!.skipReason).toBe("once_already_fired");

    // 2) 连续写代码中途切浏览器查文档，只要 dominantCategory === "coding" 仍正常命中
    const streakHit = evaluateMatchingTriggers({
      record,
      firedKeys: {},
      signal: {
        eventType: "desk.active_streak",
        summary: "连续使用电脑约 3 小时（主要为开发）",
        minutes: 185,
        category: "browser",
        dominantCategory: "coding",
        at: clock.now(),
      },
      nowMs: clock.now(),
      timeZone: tz,
    });
    expect(streakHit[0]!.matched).toBe(true);

    // 3) 锁屏前只忙了 10 分钟，不满足 fromBusyMin=45
    const shortLock = evaluateMatchingTriggers({
      record,
      firedKeys: {},
      signal: { eventType: "desk.locked", summary: "电脑刚锁屏", fromBusyMin: 10, at: clock.now() },
      nowMs: clock.now(),
      timeZone: tz,
    });
    expect(shortLock[0]!.matched).toBe(false);
    expect(shortLock[0]!.skipReason).toBe("from_busy_not_met");

    // 4) 天气变天命中
    const weatherHit = evaluateMatchingTriggers({
      record,
      firedKeys: {},
      signal: {
        eventType: "weather.changed",
        summary: "上海开始下雨",
        weatherKinds: ["rain"],
        at: clock.now(),
      },
      nowMs: clock.now(),
      timeZone: tz,
    });
    expect(weatherHit[0]!.matched).toBe(true);
  });

  test("Runtime 端到端：默认关闭与 GPS 拦截、快捷指令上报触发自主策略、桌面连续活跃/锁屏、天气剧变、Dynamic Tail、JSONL 日志与账本擦除", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-perception-e2e-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 10, 29, 7, 0, 0), tz); // 2026-11-29 15:00
    const mockModel = new MockChatModel();
    const sentNotifs: NotificationPayload[] = [];
    let currentDeskSample: DeskSample = {
      idleSec: 5,
      locked: false,
      appName: "Cursor",
      source: "local_mac",
    };
    let weatherStep = 0;

    const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("geocoding-api.open-meteo.com")) {
        return new Response(
          JSON.stringify({ results: [{ name: "上海", latitude: 31.23, longitude: 121.47 }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("api.open-meteo.com")) {
        const times: string[] = [];
        const temps: number[] = [];
        for (let i = 0; i < 30; i++) {
          const hh = String(i % 24).padStart(2, "0");
          const day = i < 24 ? "2026-11-28" : "2026-11-29";
          times.push(`${day}T${hh}:00`);
          temps.push(i < 24 ? 22 : weatherStep === 0 ? 22 : 14);
        }
        const payload =
          weatherStep === 0
            ? {
                current: {
                  time: "2026-11-29T05:00",
                  temperature_2m: 22,
                  apparent_temperature: 22,
                  weather_code: 0,
                  wind_speed_10m: 10,
                  precipitation: 0,
                },
                hourly: { time: times, temperature_2m: temps },
              }
            : {
                current: {
                  time: "2026-11-29T05:00",
                  temperature_2m: 14,
                  apparent_temperature: 12,
                  weather_code: 63,
                  wind_speed_10m: 24,
                  precipitation: 3.2,
                },
                hourly: { time: times, temperature_2m: temps },
              };
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch url: ${url}`);
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      deskSampler: async () => currentDeskSample,
      fetchImpl: fakeFetch,
      desktopSender: async (payload) => {
        sentNotifs.push(payload);
      },
    });

    try {
      const token = "psyber-perception-e2e-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-perc-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Test iPhone",
        platform: "ios",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);

      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      // 1) 默认关闭：上报返回 403 PERCEPTION_DISABLED（严守 NG-6 零静默采集）
      const disabledRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "home" }),
      });
      expect(disabledRes.status).toBe(403);

      // 2) 通过 PATCH /api/v1/settings 开启全部 4 路感知
      const patchRes = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          circadian: { dailyWakeBudget: 4, proactiveEnabled: true },
          perception: {
            enabled: true,
            desk: { enabled: true, pollIntervalSec: 60, idleThresholdMin: 5, streakGraceMin: 10 },
            place: { enabled: true },
            phone: { enabled: true },
            weather: { enabled: true, city: "Shanghai", pollIntervalMin: 45, tempSwingThresholdC: 6 },
            logEnabled: true,
          },
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as { settings: { perception: { enabled: boolean } } };
      expect(patchJson.settings.perception.enabled).toBe(true);

      // 3) 上报携带原始 GPS 经纬度被硬拦截（400 GPS_NOT_ALLOWED）
      const gpsRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "home", lat: 31.23, lon: 121.47 }),
      });
      expect(gpsRes.status).toBe(400);
      const gpsJson = (await gpsRes.json()) as { error: { code: string } };
      expect(gpsJson.error.code).toBe("GPS_NOT_ALLOWED");

      // 4) 零管家预设：在 Psyber 自己写进 schedule.triggers 之前，上报“到家”绝不会擅自唤醒
      const preTriggerHome = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "work" }),
      });
      expect(preTriggerHome.status).toBe(200);
      await runtime.waitForIdle();
      expect(mockModel.requests.length).toBe(0);

      const queueText = (text: string) =>
        mockModel.queueStream(() => [{ type: "text_delta", delta: text }]);

      // 5) Psyber 自己通过 schedule 工具查看已开启感知源，并写下自己的条件触发策略
      mockModel.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-sched-1",
          name: "tool_call",
          args: {
            name: "schedule",
            arguments: {
              schedule: {
                triggers: [
                  {
                    id: "home-tonight",
                    on: "place.entered",
                    match: { value: "home" },
                    between: { from: "15:00", to: "23:30" },
                    once: true,
                    note: "到家了叫醒我打个招呼",
                  },
                  {
                    id: "coding-3h",
                    on: "desk.active_streak",
                    match: { minMinutes: 180, category: "coding" },
                    cooldownMin: 240,
                    note: "连续写代码满 3 小时了",
                  },
                  {
                    id: "lock-after-work",
                    on: "desk.locked",
                    match: { fromBusyMin: 45 },
                    cooldownMin: 180,
                    note: "忙完一阵刚锁屏",
                  },
                  {
                    id: "rain-change",
                    on: "weather.changed",
                    match: { weatherKinds: ["rain", "temp_drop"] },
                    cooldownMin: 360,
                    note: "突然下雨降温了",
                  },
                ],
              },
              why: "按自己的节奏盯这四个时刻",
            },
          },
        },
      ]);
      queueText("好，我记着自己的节奏了。");

      const chatRes = await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "今天在公司赶代码", clientMessageId: "c-perc-1" }),
      });
      expect(chatRes.status).toBe(202);
      await runtime.engine.waitForTurnIdle();
      await runtime.waitForIdle();

      // 验证 Dynamic Tail 注入了 <perception> 位置：公司
      const firstPromptUserMsg = mockModel.requests[0]?.messages.at(-1)?.content;
      const firstPromptText = typeof firstPromptUserMsg === "string" ? firstPromptUserMsg : "";
      expect(firstPromptText).toContain("<perception>");
      expect(firstPromptText).toContain("位置：公司");

      // 6) 活跃对话期内（刚聊完 5 分钟）到家 → 受 30m 活跃窗口保护不额外触发唤醒，且不消耗 once
      clock.advance(5 * 60_000); // 15:05
      const activeChatHome = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "home" }),
      });
      expect(activeChatHome.status).toBe(200);
      await runtime.waitForIdle();
      const callsBeforeOffline = mockModel.requests.length;

      // 离开家并推进 40 分钟（走出活跃对话窗）→ 再次到家命中 once 触发器！
      clock.advance(35 * 60_000); // 15:40
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "out" }),
      });
      clock.advance(10 * 60_000); // 15:50
      queueText("刚看你到家了，今天累不累？");
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "home" }),
      });
      await runtime.waitForIdle();
      expect(mockModel.requests.length).toBe(callsBeforeOffline + 1);
      expect(sentNotifs.length).toBe(1);
      const wakeCallText = String(mockModel.requests.at(-1)?.messages.at(-1)?.content ?? "");
      expect(wakeCallText).toContain("感知条件触发（到达「在家」）");
      expect(wakeCallText).toContain("到家了叫醒我打个招呼");

      // 验证 once 触发器已从现行只读视图中移除，且今日唤醒额度消耗 1/4
      const settingsAfterHome = (await (
        await runtime.app.request("/api/v1/settings", { headers })
      ).json()) as {
        residentSchedule: {
          budget: { used: number; limit: number };
          schedule: { triggers: Array<{ id: string }> };
        };
      };
      expect(settingsAfterHome.residentSchedule.budget.used).toBe(1);
      expect(settingsAfterHome.residentSchedule.schedule.triggers.some((t) => t.id === "home-tonight")).toBe(false);

      // 7) 连续写代码满 3 小时（按 8 分钟步进连续采样，中途短切浏览器查文档）→ 触发 coding-3h
      currentDeskSample = { idleSec: 5, locked: false, appName: "Cursor", source: "local_mac" };
      await runtime.perception.pollDesk();
      for (let step = 1; step <= 23; step++) {
        clock.advance(8 * 60_000); // 23 * 8 = 184 分钟
        currentDeskSample =
          step === 10
            ? { idleSec: 10, locked: false, appName: "Safari", source: "local_mac" }
            : { idleSec: 5, locked: false, appName: "Cursor", source: "local_mac" };
        if (step === 23) {
          queueText("连着写三小时代码了，起来伸个懒腰吧。");
        }
        await runtime.perception.pollDesk();
      }
      await runtime.waitForIdle();
      expect(sentNotifs.length).toBe(2);

      // 重置连续未回计数器（模拟用户回了一句，之后继续连续工作 40 分钟再锁屏）
      queueText("收到，去倒杯水。");
      await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "马上歇会儿", clientMessageId: "c-perc-2" }),
      });
      await runtime.engine.waitForTurnIdle();
      await runtime.waitForIdle();
      for (let i = 0; i < 5; i++) {
        clock.advance(8 * 60_000); // 连续工作 40 分钟（走出 30m 活跃对话窗）
        currentDeskSample = { idleSec: 5, locked: false, appName: "Cursor", source: "local_mac" };
        await runtime.perception.pollDesk();
      }
      clock.advance(1 * 60_000);

      // 8) 忙完锁屏 + 用户勿扰护栏：开启勿扰时锁屏被拦且不耗额度
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: true }),
      });
      currentDeskSample = { idleSec: 30, locked: true, appName: null, source: "local_mac" };
      const callsBeforeLockedDnd = mockModel.requests.length;
      await runtime.perception.pollDesk();
      await runtime.waitForIdle();
      expect(mockModel.requests.length).toBe(callsBeforeLockedDnd);

      // 关闭勿扰并模拟天气从晴转雨+降温 8°C → 命中 rain-change 触发器！
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: false }),
      });
      weatherStep = 0;
      await runtime.perception.pollWeather(); // 首次基线晴 22°C，不触发 changed
      clock.advance(45 * 60_000); // 20:17
      weatherStep = 1;
      queueText("外面刚下起雨还降温了，出门记得带伞。");
      await runtime.perception.pollWeather();
      await runtime.waitForIdle();
      expect(sentNotifs.length).toBe(3);

      // 9) 检查 JSONL 调试日志已落盘（含 signal / trigger_blocked / trigger_woke）
      const logPath = path.join(dataDir, "logs", "perception.jsonl");
      const logContent = await fs.readFile(logPath, "utf8");
      expect(logContent).toContain(`"kind":"signal"`);
      expect(logContent).toContain(`"kind":"trigger_blocked"`);
      expect(logContent).toContain(`"blockReason":"user_undisturbed"`);
      expect(logContent).toContain(`"kind":"trigger_woke"`);

      // 10) 检查透明感知账本与按域一键擦除
      const ledgerBefore = (await (
        await runtime.app.request("/api/v1/perception/ledger", { headers })
      ).json()) as {
        enabled: boolean;
        counts: { desk: number; place: number; phone: number; weather: number };
        recentEvents: unknown[];
      };
      expect(ledgerBefore.enabled).toBe(true);
      expect(ledgerBefore.counts.place).toBeGreaterThan(0);
      expect(ledgerBefore.counts.weather).toBeGreaterThan(0);

      // 仅擦除 mobile（place + phone），weather 保留
      const delMobile = await runtime.app.request("/api/v1/perception/ledger/mobile", {
        method: "DELETE",
        headers,
      });
      expect(delMobile.status).toBe(200);
      const ledgerMid = (await (
        await runtime.app.request("/api/v1/perception/ledger", { headers })
      ).json()) as {
        snapshot: { place: unknown; weather: unknown };
        counts: { place: number; weather: number };
      };
      expect(ledgerMid.counts.place).toBe(0);
      expect(ledgerMid.snapshot.place).toBeNull();
      expect(ledgerMid.counts.weather).toBeGreaterThan(0);
      expect(ledgerMid.snapshot.weather).not.toBeNull();

      // 擦除 all → 账本与日志彻底清空
      const delAll = await runtime.app.request("/api/v1/perception/ledger/all", {
        method: "DELETE",
        headers,
      });
      expect(delAll.status).toBe(200);
      const ledgerAfter = (await (
        await runtime.app.request("/api/v1/perception/ledger", { headers })
      ).json()) as {
        counts: Record<string, number>;
        recentEvents: unknown[];
      };
      expect(ledgerAfter.counts).toEqual({
        desk: 0,
        place: 0,
        phone: 0,
        weather: 0,
        music: 0,
        routine: 0,
        ambient: 0,
        presence: 0,
        calendar_busy: 0,
        habit: 0,
      });
      expect(ledgerAfter.recentEvents).toEqual([]);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：合盖休眠防虚高、desk.idle 长空闲命中、关门拦截、精确 lastBusyMin、place/phone 过期与换城不误报", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-perception-reg-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 10, 29, 2, 0, 0), tz); // 2026-11-29 10:00
    const mockModel = new MockChatModel();
    const sentNotifs: NotificationPayload[] = [];
    let currentDeskSample: DeskSample = {
      idleSec: 5,
      locked: false,
      appName: "Cursor",
      source: "local_mac",
    };

    const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("geocoding-api.open-meteo.com")) {
        const isBeijing = url.includes("Beijing");
        return new Response(
          JSON.stringify({
            results: [
              isBeijing
                ? { name: "北京", latitude: 39.9, longitude: 116.4 }
                : { name: "上海", latitude: 31.23, longitude: 121.47 },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("api.open-meteo.com")) {
        const isBeijing = url.includes("latitude=39.9");
        return new Response(
          JSON.stringify({
            current: {
              time: "2026-11-29T10:00",
              temperature_2m: isBeijing ? 2 : 22,
              apparent_temperature: isBeijing ? -1 : 22,
              weather_code: isBeijing ? 63 : 0, // 北京下雨、上海晴
              wind_speed_10m: 12,
              precipitation: isBeijing ? 2 : 0,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      deskSampler: async () => currentDeskSample,
      fetchImpl: fakeFetch,
      desktopSender: async (payload) => {
        sentNotifs.push(payload);
      },
    });

    try {
      const token = "psyber-perception-reg-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-reg-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Reg Client",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          circadian: { dailyWakeBudget: 5, proactiveEnabled: true },
          perception: {
            enabled: true,
            desk: { enabled: true, pollIntervalSec: 60, idleThresholdMin: 5, streakGraceMin: 10 },
            place: { enabled: true },
            phone: { enabled: true },
            weather: { enabled: true, city: "Shanghai", pollIntervalMin: 45, tempSwingThresholdC: 6 },
            logEnabled: true,
          },
        }),
      });

      // #1 & #7b：合盖休眠 8 小时后恢复 active 必须重置 streak，不能算出 480m；且 5 分钟连续活跃即可发信号
      await runtime.perception.pollDesk(); // 10:00 开始活跃
      clock.advance(5 * 60_000); // 10:05
      const sigs5m = await runtime.perception.pollDesk();
      expect(sigs5m.some((s) => s.eventType === "desk.active_streak" && s.minutes === 5)).toBe(true);

      // 模拟合盖休眠 8 小时（无中间采样）
      clock.advance(8 * 3600_000); // 18:05
      const afterSleepSigs = await runtime.perception.pollDesk();
      expect(afterSleepSigs).toEqual([]);
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(0);

      // #5：活跃 20 分钟后转 idle（已空闲 6 分钟），lastBusyMin 应扣除 6 分钟空闲，绝不算 26 分钟
      for (let i = 0; i < 4; i++) {
        clock.advance(5 * 60_000);
        await runtime.perception.pollDesk();
      }
      // 此时已连续活跃 20 分钟；6 分钟后采样发现 idleSec=360 (6m)
      clock.advance(6 * 60_000);
      currentDeskSample = { idleSec: 360, locked: false, appName: "Cursor", source: "local_mac" };
      const idleEdge = await runtime.perception.pollDesk();
      expect(idleEdge[0]?.eventType).toBe("desk.idle");
      expect(idleEdge[0]?.fromBusyMin).toBe(20);
      expect(runtime.perception.getSnapshot().desk?.lastBusyMin).toBe(20);

      // #2：设置 desk.idle(minMinutes=20) 触发器，继续空闲到 20m 时通过 ephemeral 信号命中唤醒（且账本不重复刷）
      const schedStore = runtime.events;
      schedStore.setCursor(
        "schedule:resident",
        JSON.stringify({
          schedule: {
            daily: [],
            alarms: [],
            dnd: [],
            triggers: [
              {
                id: "idle-20m",
                on: "desk.idle",
                match: { minMinutes: 20 },
                cooldownMin: 180,
                note: "空闲满 20 分钟了",
              },
              {
                id: "home-door-check",
                on: "place.entered",
                match: { value: "home" },
                cooldownMin: 60,
                note: "到家测试关门护栏",
              },
            ],
          },
          why: "回归测试",
          updatedAt: clock.now(),
        }),
      );

      const deskLedgerBefore = runtime.perception.getLedger().counts.desk;
      clock.advance(14 * 60_000); // 累计空闲 20 分钟
      currentDeskSample = { idleSec: 20 * 60, locked: false, appName: "Cursor", source: "local_mac" };
      mockModel.queueStream(() => [{ type: "text_delta", delta: "歇了二十分钟啦。" }]);
      await runtime.perception.pollDesk();
      await runtime.waitForIdle();
      expect(sentNotifs.length).toBe(1);
      // ephemeral 空闲信号不重复写入 perception_events 账本
      expect(runtime.perception.getLedger().counts.desk).toBe(deskLedgerBefore);

      // #3：关门态（door.state === "closed"）下感知触发器必须被拦截，绝不唤醒
      runtime.config.door = { state: "closed", note: "独处中", updatedAt: clock.now() };
      const callsBeforeClosed = mockModel.requests.length;
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "home" }),
      });
      await runtime.waitForIdle();
      expect(mockModel.requests.length).toBe(callsBeforeClosed);
      const regLog = await fs.readFile(path.join(dataDir, "logs", "perception.jsonl"), "utf8");
      expect(regLog).toContain(`"blockReason":"door_closed"`);
      runtime.config.door = { state: "open", note: null, updatedAt: clock.now() };

      // #7a：切换天气城市（上海晴 -> 北京雨）不误报 weather.changed
      const shSigs = await runtime.perception.pollWeather();
      expect(shSigs).toEqual([]);
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ perception: { weather: { city: "Beijing" } } }),
      });
      const bjSigs = await runtime.perception.pollWeather();
      expect(bjSigs).toEqual([]);
      expect(runtime.perception.getSnapshot().weather?.locationLabel).toBe("北京");

      // #6：place 跨日显示 MM-DD HH:mm起，phone 超 18h 过期不注入，place 超 48h 过期不注入
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "phone", value: "driving" }),
      });
      // 推进 20 小时（跨到次日，phone > 18h 过期，place < 48h 仍有效且带日期）
      clock.advance(20 * 3600_000);
      const line20h = runtime.perception.renderContextLine({ activeChatRecent: false });
      expect(line20h).not.toBeNull();
      expect(line20h!).toContain("位置：在家（11-29 ");
      expect(line20h!).not.toContain("驾驶专注");

      // 再推进 30 小时（place 累计 50h > 48h，亦过期不再注入）
      clock.advance(30 * 3600_000);
      const line50h = runtime.perception.renderContextLine({ activeChatRecent: false });
      expect(line50h).toBeNull();
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 08 Slice 1：客户端 desk 优先防同机双采、inCall 通话态、music/routine/ambient/presence/calendar_busy 与硬脱敏", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-perception-s08-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    // 2026-02-14 14:00（中国春节调休补班周六，用于验证 ambient 调休识别）
    const clock = new VirtualClock(Date.UTC(2026, 1, 14, 6, 0, 0), tz);
    const mockModel = new MockChatModel();
    const sentNotifs: NotificationPayload[] = [];
    let localDeskCalls = 0;
    let weatherPollStep = 0;

    const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("air-quality-api.open-meteo.com")) {
        return new Response(
          JSON.stringify({
            current: { us_aqi: weatherPollStep >= 2 ? 175 : 45 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("api.open-meteo.com")) {
        return new Response(
          JSON.stringify({
            current: {
              time: "2026-02-14T14:00",
              temperature_2m: 12,
              apparent_temperature: 10,
              weather_code: 1,
              wind_speed_10m: 8,
              precipitation: 0,
            },
            daily: {
              time: ["2026-02-13", "2026-02-14"],
              sunrise: ["2026-02-13T06:40", "2026-02-14T06:39"],
              sunset: ["2026-02-13T17:41", "2026-02-14T17:42"],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      deskSampler: async () => {
        localDeskCalls += 1;
        return { idleSec: 1, locked: false, appName: "Safari", source: "local_mac" };
      },
      fetchImpl: fakeFetch,
      desktopSender: async (payload) => {
        sentNotifs.push(payload);
      },
    });

    try {
      const token = "psyber-s08-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-s08-1",
        tokenHash: hashBearerToken(token),
        deviceName: "MacBook Pro",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      // 开启全部 Spec 08 新增感知域
      const patchRes = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          circadian: { dailyWakeBudget: 5, proactiveEnabled: true },
          perception: {
            enabled: true,
            desk: { enabled: true, localFallback: true, pollIntervalSec: 60 },
            weather: { enabled: true, city: "上海", latitude: 31.23, longitude: 121.47 },
            music: { enabled: true, includeTrackInfo: true },
            routine: { enabled: true },
            ambient: { enabled: true, region: "CN", autoSyncTimezone: true },
            presence: { enabled: true },
            calendarBusy: { enabled: true },
            logEnabled: false,
          },
        }),
      });
      expect(patchRes.status).toBe(200);

      // 1) 客户端上报 desk（含本地脱敏 category 与 inCall）后，服务端本机 pollDesk 自动抑制防双采
      const clientDeskRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({
          sensor: "desk",
          idleSec: 0,
          locked: false,
          category: "coding",
          inCall: true,
          deviceId: "mac-work",
          devicePlatform: "macos",
        }),
      });
      expect(clientDeskRes.status).toBe(200);
      const clientDeskJson = (await clientDeskRes.json()) as {
        events: Array<{ eventType: string }>;
      };
      expect(clientDeskJson.events.some((e) => e.eventType === "desk.call_started")).toBe(true);
      expect(runtime.perception.getSnapshot().desk?.source).toBe("client:macos");
      expect(runtime.perception.getSnapshot().desk?.inCall).toBe(true);

      // 宽限期内本机 pollDesk 被抑制（localDeskCalls 仍为 0）
      await runtime.perception.pollDesk();
      expect(localDeskCalls).toBe(0);

      // 推进 4 分钟超过客户端宽限期后，localFallback=true 允许平滑回退本机兜底
      clock.advance(4 * 60_000);
      await runtime.perception.pollDesk();
      expect(localDeskCalls).toBe(1);

      // 2) music 两态：开始放歌发 music.started，切歌更新快照不刷屏，隐匿歌名挡位不泄漏标题
      const musicStart = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({
          sensor: "music",
          value: "playing",
          title: "夜曲",
          artist: "测试歌手",
          source: "client:macos",
        }),
      });
      expect(musicStart.status).toBe(200);
      const musicStartJson = (await musicStart.json()) as {
        events: Array<{ eventType: string }>;
      };
      expect(musicStartJson.events.map((e) => e.eventType)).toEqual(["music.started"]);
      expect(runtime.perception.renderContextLine({ activeChatRecent: false })).toContain(
        "听歌：《夜曲》- 测试歌手",
      );

      // 切歌不重复触发 music.started
      const musicNext = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "music", value: "playing", title: "晴天" }),
      });
      const musicNextJson = (await musicNext.json()) as { events: unknown[] };
      expect(musicNextJson.events).toEqual([]);

      // 关闭 includeTrackInfo 后不暴露歌名
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ perception: { music: { includeTrackInfo: false } } }),
      });
      expect(runtime.perception.renderContextLine({ activeChatRecent: false })).toContain(
        "听歌：正在听音乐",
      );
      expect(runtime.perception.renderContextLine({ activeChatRecent: false })).not.toContain("晴天");

      // 3) routine 生活节律 + presence 在场感（不刷账本）
      const wokeRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up", source: "app_intent" }),
      });
      expect(wokeRes.status).toBe(200);
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "sleep_summary", hours: 5.5 }),
      });
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "presence", value: "active", platform: "ios" }),
      });
      const ledgerBeforeCal = runtime.perception.getLedger();
      expect(ledgerBeforeCal.counts.routine).toBe(1);
      expect(ledgerBeforeCal.counts.presence).toBe(0);
      expect(ledgerBeforeCal.snapshot.presence?.platform).toBe("ios");

      // 4) calendar_busy 硬拦截日程明细字段，合法脱敏区间自动按时钟发起止边沿并触发唤醒
      const badCal = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({
          sensor: "calendar_busy",
          windows: [{ startMs: clock.now(), endMs: clock.now() + 3600_000, title: "机密会议" }],
        }),
      });
      expect(badCal.status).toBe(400);
      const badCalJson = (await badCal.json()) as { error: { code: string } };
      expect(badCalJson.error.code).toBe("CALENDAR_DETAIL_NOT_ALLOWED");

      // 配置一条 calendar.busy_ended 自主触发器
      runtime.events.setCursor(
        "schedule:resident",
        JSON.stringify({
          schedule: {
            daily: [],
            alarms: [],
            dnd: [],
            triggers: [
              {
                id: "after-busy",
                on: "calendar.busy_ended",
                cooldownMin: 60,
                note: "忙完日程了轻声问候",
              },
            ],
          },
          why: "测试忙闲结束",
          updatedAt: clock.now(),
        }),
      );

      const busyStart = clock.now() - 5 * 60_000;
      const busyEnd = clock.now() + 25 * 60_000;
      const okCal = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({
          sensor: "calendar_busy",
          windows: [{ startMs: busyStart, endMs: busyEnd }],
        }),
      });
      expect(okCal.status).toBe(200);
      expect(runtime.perception.renderContextLine({ activeChatRecent: false })).toContain("日程：忙碌中");

      // 推进时钟跨过 busyEnd → 触发 calendar.busy_ended 与自主唤醒
      mockModel.queueStream(() => [{ type: "text_delta", delta: "刚忙完吧，歇口气。" }]);
      clock.advance(26 * 60_000);
      const calEndSigs = await runtime.perception.tickCalendarBusy();
      await runtime.waitForIdle();
      expect(calEndSigs.map((s) => s.eventType)).toEqual(["calendar.busy_ended"]);
      expect(sentNotifs.length).toBe(1);

      // 5) ambient：法定调休识别 + Open-Meteo 日落与 AQI 恶化边沿 + 时区校验与自动同步
      weatherPollStep = 1;
      await runtime.perception.pollWeather();
      weatherPollStep = 2;
      const aqiSigs = await runtime.perception.pollWeather();
      expect(aqiSigs.length).toBe(1);
      expect(aqiSigs[0]!.weatherKinds).toContain("aqi_bad");
      const lineAmbient = runtime.perception.renderContextLine({ activeChatRecent: false }) ?? "";
      expect(lineAmbient).toContain("今日：春节调休补班");
      expect(lineAmbient).toContain("AQI 175");
      expect(lineAmbient).toContain("日落 17:42");

      const badTz = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "timezone", value: "Mars/Olympus" }),
      });
      expect(badTz.status).toBe(400);

      const okTz = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "timezone", value: "Asia/Tokyo" }),
      });
      expect(okTz.status).toBe(200);
      // 开启了 autoSyncTimezone，runtime.config.timezone 已自动切换
      expect(runtime.config.timezone).toBe("Asia/Tokyo");

      // 6) 新域分项擦除（仅擦 calendar_busy）
      const delCal = await runtime.app.request("/api/v1/perception/ledger/calendar_busy", {
        method: "DELETE",
        headers,
      });
      expect(delCal.status).toBe(200);
      expect(runtime.perception.getSnapshot().calendarBusy).toBeNull();
      expect(runtime.perception.getLedger().counts.calendar_busy).toBe(0);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 08 Slice 1 审查回归：ambient 关闭不采 AQI、calendar_busy 过期不误报、music 超期重置、desk.call_ended 断档防误报、routine 防抖与后开自动时区同步", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-perception-s08-reg-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 2, 10, 2, 0, 0), tz); // 2026-03-10 10:00
    const mockModel = new MockChatModel();
    let aqiFetchCount = 0;

    const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("air-quality-api.open-meteo.com")) {
        aqiFetchCount += 1;
        return new Response(JSON.stringify({ current: { us_aqi: 190 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("api.open-meteo.com")) {
        return new Response(
          JSON.stringify({
            current: {
              time: "2026-03-10T10:00",
              temperature_2m: 18,
              apparent_temperature: 18,
              weather_code: 0,
              wind_speed_10m: 8,
              precipitation: 0,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      fetchImpl: fakeFetch,
    });

    try {
      const token = "psyber-s08-reg-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-s08-reg",
        tokenHash: hashBearerToken(token),
        deviceName: "Reg Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      // 1) ambient.enabled=false 时 pollWeather 绝不请求 AQI，也不写入 usAqi 或发 aqi_bad
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          perception: {
            enabled: true,
            desk: { enabled: true, pollIntervalSec: 60, streakGraceMin: 10 },
            weather: { enabled: true, city: "上海", latitude: 31.23, longitude: 121.47 },
            music: { enabled: true, includeTrackInfo: true },
            routine: { enabled: true },
            ambient: { enabled: false, region: "CN", autoSyncTimezone: false },
            calendarBusy: { enabled: true },
            logEnabled: false,
          },
        }),
      });

      await runtime.perception.pollWeather();
      const secondPoll = await runtime.perception.pollWeather();
      expect(aqiFetchCount).toBe(0);
      expect(secondPoll).toEqual([]);
      expect(runtime.perception.getSnapshot().weather?.usAqi).toBeUndefined();

      // 2) calendar_busy：极远 untilMs 夹逼在 24h 内；跨 26h 过期后补报空日程不误报 calendar.busy_ended
      const farFuture = clock.now() + 365 * 24 * 3600_000;
      const busyRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "calendar_busy", value: "busy", untilMs: farFuture }),
      });
      expect(busyRes.status).toBe(200);
      const firstEnd = runtime.perception.getSnapshot().calendarBusy?.windows[0]?.endMs ?? 0;
      expect(firstEnd - clock.now()).toBeLessThanOrEqual(24 * 3600_000);
      expect(runtime.perception.getSnapshot().calendarBusy?.inBusy).toBe(true);

      clock.advance(26 * 3600_000);
      const staleFreeRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "calendar_busy", windows: [] }),
      });
      expect(staleFreeRes.status).toBe(200);
      const staleFreeJson = (await staleFreeRes.json()) as { events: Array<{ eventType: string }> };
      expect(staleFreeJson.events).toEqual([]);

      // 3) music：长时间未收到 stopped（超过 2h 过期）后再次上报 playing 须重新发 music.started
      const m1 = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "music", value: "playing", title: "早安曲" }),
      });
      const m1Json = (await m1.json()) as { events: Array<{ eventType: string }> };
      expect(m1Json.events.map((e) => e.eventType)).toEqual(["music.started"]);
      const firstChangedAt = runtime.perception.getSnapshot().music?.changedAt;

      clock.advance(3 * 3600_000);
      const m2 = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "music", value: "playing", title: "晚安曲" }),
      });
      const m2Json = (await m2.json()) as { events: Array<{ eventType: string }> };
      expect(m2Json.events.map((e) => e.eventType)).toEqual(["music.started"]);
      expect(runtime.perception.getSnapshot().music?.changedAt).toBeGreaterThan(firstChangedAt!);

      // 4) desk.call_ended：通话中休眠断档 6 小时后恢复非通话，不误报 desk.call_ended
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "desk", idleSec: 0, locked: false, inCall: true }),
      });
      expect(runtime.perception.getSnapshot().desk?.inCall).toBe(true);

      clock.advance(6 * 3600_000);
      const afterSleepDesk = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "desk", idleSec: 0, locked: false, inCall: false }),
      });
      const afterSleepDeskJson = (await afterSleepDesk.json()) as {
        events: Array<{ eventType: string }>;
      };
      expect(afterSleepDeskJson.events.some((e) => e.eventType === "desk.call_ended")).toBe(false);

      // 5) routine：10 分钟内重复上报 woke_up 自动防抖，不重复记账本
      const r1 = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up" }),
      });
      expect(((await r1.json()) as { events: unknown[] }).events.length).toBe(1);

      clock.advance(2 * 60_000);
      const r2 = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up" }),
      });
      const r2Json = (await r2.json()) as { changed: boolean; events: unknown[] };
      expect(r2Json.changed).toBe(false);
      expect(r2Json.events).toEqual([]);
      expect(runtime.perception.getLedger().counts.routine).toBe(1);

      // 6) timezone：先关闭 autoSyncTimezone 上报 Asia/Tokyo，再开启后重报同一时区也能同步到 config.timezone
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ perception: { ambient: { enabled: true, autoSyncTimezone: false } } }),
      });
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "timezone", value: "Asia/Tokyo" }),
      });
      expect(runtime.config.timezone).toBe("Asia/Shanghai");

      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ perception: { ambient: { enabled: true, autoSyncTimezone: true } } }),
      });
      const tzRetry = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "timezone", value: "Asia/Tokyo" }),
      });
      expect(tzRetry.status).toBe(200);
      expect(runtime.config.timezone).toBe("Asia/Tokyo");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("回归：place/phone 中文别名 match.value 归一化、旧规则兼容与外出不重复发 place.entered/left", async () => {
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 11, 7, 11, 0, 0), tz); // 19:00

    // 1) 新写入规则把中文别名归一化为标准语义值
    const parsed = parseResidentSchedule(
      {
        triggers: [
          { id: "left-home", on: "place.left", match: { value: "在家" }, note: "出门了" },
          { id: "enter-home", on: "place.entered", match: { value: "家里" }, note: "回家了" },
          { id: "phone-work", on: "phone.focus_started", match: { value: "工作" }, note: "进入工作专注" },
        ],
      },
      clock.now(),
      tz,
    );
    expect(parsed.triggers?.map((t) => t.match?.value)).toEqual(["home", "home", "work"]);

    // 2) 模拟修复前已落盘到 SQLite 的中文 match.value 旧规则，不重写也能命中标准英文信号
    const legacyRecord: ResidentScheduleRecord = {
      schedule: {
        daily: [],
        alarms: [],
        dnd: [],
        triggers: [
          { id: "legacy-left", on: "place.left", match: { value: "在家" }, cooldownMin: 240, note: "旧规则出门" },
          { id: "legacy-enter", on: "place.entered", match: { value: "在家" }, cooldownMin: 240, note: "旧规则回家" },
        ],
      },
      why: "旧规则",
      updatedAt: clock.now(),
    };
    expect(
      evaluateMatchingTriggers({
        record: legacyRecord,
        firedKeys: {},
        signal: { eventType: "place.left", summary: "离开了「在家」", value: "home", at: clock.now() },
        nowMs: clock.now(),
        timeZone: tz,
      })[0]?.matched,
    ).toBe(true);
    expect(
      evaluateMatchingTriggers({
        record: legacyRecord,
        firedKeys: {},
        signal: { eventType: "place.entered", summary: "到达「在家」", value: "home", at: clock.now() },
        nowMs: clock.now(),
        timeZone: tz,
      })[0]?.matched,
    ).toBe(true);

    // 3) Runtime 验证：home -> out 仅产 place.left；out -> home 仅产 place.entered；首次 out 提示 "外出了"
    const dataDir = path.join(os.tmpdir(), `psyber-place-dedup-${crypto.randomUUID()}`);
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });
    try {
      const token = "psyber-place-dedup-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-place-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Test iPhone",
        platform: "ios",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ perception: { enabled: true, place: { enabled: true } } }),
      });

      // 首次直接报 out -> "外出了"（不是 "到达「外出」"）
      const initOut = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "out" }),
      });
      const initOutJson = (await initOut.json()) as { events: Array<{ eventType: string; summary: string }> };
      expect(initOutJson.events.map((e) => [e.eventType, e.summary])).toEqual([["place.entered", "外出了"]]);

      // out -> home：不发 "离开了「外出」"，只发 "到达「在家」"
      clock.advance(5 * 60_000);
      const arriveHome = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "home" }),
      });
      const arriveHomeJson = (await arriveHome.json()) as {
        events: Array<{ eventType: string; summary: string }>;
      };
      expect(arriveHomeJson.events.map((e) => [e.eventType, e.summary])).toEqual([
        ["place.entered", "到达「在家」"],
      ]);

      // home -> out：只发 "离开了「在家」"，不再重复发 "到达「外出」"，且快照与余光仍显示「外出」
      clock.advance(5 * 60_000);
      const leaveHome = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "out" }),
      });
      const leaveHomeJson = (await leaveHome.json()) as {
        events: Array<{ eventType: string; summary: string }>;
      };
      expect(leaveHomeJson.events.map((e) => [e.eventType, e.summary])).toEqual([
        ["place.left", "离开了「在家」"],
      ]);
      expect(runtime.perception.getSnapshot().place?.value).toBe("out");
      expect(runtime.perception.renderContextLine({ activeChatRecent: false })).toContain("位置：外出");

      // work -> home（跨具体地点直跳）仍正常发两条
      clock.advance(5 * 60_000);
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "work" }),
      });
      clock.advance(5 * 60_000);
      const workToHome = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "place", value: "home" }),
      });
      const workToHomeJson = (await workToHome.json()) as {
        events: Array<{ eventType: string; summary: string }>;
      };
      expect(workToHomeJson.events.map((e) => [e.eventType, e.summary])).toEqual([
        ["place.left", "离开了「公司」"],
        ["place.entered", "到达「在家」"],
      ]);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("getSleepWindowEndMs 与 computeNextScheduleDelayMs 对暂缓触发器/通知的精准定时计算", () => {
    const tz = "Asia/Shanghai";
    // 睡眠窗 01:30 ~ 07:30，当前 07:18 -> 结束在 12 分钟后
    const morning = Date.UTC(2026, 11, 13, 23, 18, 0); // 2026-12-14 07:18 CST
    const endMs = getSleepWindowEndMs(morning, tz, {
      sleepStart: "01:30",
      sleepEnd: "07:30",
      bedtimeIdleMin: 30,
      bedtimeForceAfterSleepEndMin: 240,
      heartbeatIntervalMin: 30,
      proactiveEnabled: true,
      dailyWakeBudget: 5,
      proactiveMinGapMin: 240,
      proactiveCooldownMin: 180,
    });
    expect(endMs).toBe(Date.UTC(2026, 11, 13, 23, 30, 0));

    const delayInSleep = computeNextScheduleDelayMs(null, {}, null, morning, tz, {
      pendingTriggers: [
        {
          triggerId: "t1",
          firedKey: "trigger:t1",
          signal: { eventType: "routine.woke_up", summary: "刚起床", at: morning },
          reason: "in_sleep_window",
          enqueuedAt: morning,
          retryCount: 0,
          nextRetryAt: morning,
        },
      ],
      inSleepWindow: true,
      sleepEndsAtMs: endMs,
    });
    expect(delayInSleep).toBe(12 * 60_000);

    // 处于用户勿扰时，不自旋调度，等开关关闭时触发
    const delayUndisturbed = computeNextScheduleDelayMs(null, {}, null, morning, tz, {
      pendingTriggers: [
        {
          triggerId: "t1",
          firedKey: "trigger:t1",
          signal: { eventType: "routine.woke_up", summary: "刚起床", at: morning },
          reason: "user_undisturbed",
          enqueuedAt: morning,
          retryCount: 0,
          nextRetryAt: morning,
        },
      ],
      userUndisturbed: true,
    });
    expect(delayUndisturbed).toBeNull();

    // API 错误重试退避 5 分钟
    const delayBackoff = computeNextScheduleDelayMs(null, {}, null, morning, tz, {
      pendingNotifications: [
        {
          id: "n1",
          payload: { kind: "wake", title: "Psyber", body: "hi", turnId: "t1" },
          reason: "channel_error",
          channels: ["webhook"],
          createdAt: morning,
          retryCount: 1,
          nextRetryAt: morning + PENDING_NOTIFICATION_RETRY_BACKOFF_MS,
        },
      ],
    });
    expect(delayBackoff).toBe(PENDING_NOTIFICATION_RETRY_BACKOFF_MS);
  });

  test("一次性信号被睡眠窗/勿扰拦截后出窗自动补发，且对立信号与用户主动聊天自动淘汰旧暂缓", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-trigger-catchup-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 11, 13, 22, 40, 0), tz); // 2026-12-14 06:40 CST
    const mockModel = new MockChatModel();
    const sentNotifs: NotificationPayload[] = [];
    let currentDeskSample: DeskSample = {
      idleSec: 5,
      locked: false,
      appName: "Cursor",
      source: "local_mac",
    };

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      deskSampler: async () => currentDeskSample,
      desktopSender: async (payload) => {
        sentNotifs.push(payload);
      },
    });

    try {
      const token = "psyber-catchup-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-catchup-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Test iPhone",
        platform: "ios",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          circadian: {
            sleepStart: "07:00",
            sleepEnd: "07:30",
            // 本用例专注测触发器暂缓与补发，放宽 bedtime 静默/强截断窗口避免 06:40 初始化对话在 12:20 触发昨夜补跑干扰断言
            bedtimeIdleMin: 480,
            bedtimeForceAfterSleepEndMin: 480,
            dailyWakeBudget: 10,
            proactiveEnabled: true,
            proactiveMinGapMin: 1440,
          },
          perception: {
            enabled: true,
            desk: { enabled: true, pollIntervalSec: 60, idleThresholdMin: 5, streakGraceMin: 10 },
            routine: { enabled: true },
            logEnabled: true,
          },
        }),
      });

      // 由 Psyber 写入触发器：routine.woke_up / routine.low_battery / desk.locked
      mockModel.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-sched-catchup",
          name: "tool_call",
          args: {
            name: "schedule",
            arguments: {
              schedule: {
                dnd: [{ when: { time: { from: "12:00", to: "13:00" } }, note: "午休" }],
                triggers: [
                  { id: "woke", on: "routine.woke_up", cooldownMin: 360, note: "道早安" },
                  { id: "bat", on: "routine.low_battery", cooldownMin: 240, note: "提醒充电" },
                  { id: "lock", on: "desk.locked", cooldownMin: 240, note: "锁屏休息了" },
                ],
              },
              why: "测试暂缓补发",
            },
          },
        },
      ]);
      mockModel.queueStream(() => [{ type: "text_delta", delta: "设好了" }]);
      await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "先记着作息触发器", clientMessageId: "c-init" }),
      });
      await runtime.engine.waitForTurnIdle();
      await runtime.waitForIdle();

      // 睡眠窗内先后累计两条一次性信号：07:09 low_battery + 07:18 woke_up
      clock.jumpToWallClock(2026, 12, 14, 7, 12, 0);
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "low_battery", batteryPct: 15 }),
      });
      clock.jumpToWallClock(2026, 12, 14, 7, 18, 0);
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up" }),
      });
      await runtime.waitForIdle();
      // 睡眠窗内不立刻唤醒
      expect(sentNotifs.length).toBe(0);

      // 07:25 仍在睡眠窗内 -> tickHeartbeat 保持 idle 且不丢弃
      clock.jumpToWallClock(2026, 12, 14, 7, 25, 0);
      const stillSleep = await runtime.tickHeartbeat();
      expect(stillSleep.action).toBe("idle");

      // 07:31 走出睡眠窗 -> 两条合并为【单次】唤醒（只发 1 条通知，绝不连续两次唤醒）！
      clock.jumpToWallClock(2026, 12, 14, 7, 31, 0);
      mockModel.queueStream(() => [{ type: "text_delta", delta: "早安！刚看到你醒了，手机记得顺便插电。" }]);
      const caughtUp = await runtime.tickHeartbeat();
      expect(caughtUp.action).toBe("trigger_catchup");
      if (caughtUp.action === "trigger_catchup") {
        expect(caughtUp.mergedTriggerIds).toEqual(["bat", "woke"]);
        expect(caughtUp.reason).toContain("合并感知条件触发");
        expect(caughtUp.reason).toContain("07:12");
        expect(caughtUp.reason).toContain("07:18");
        expect(caughtUp.reason).toContain("夜间睡眠窗");
      }
      expect(sentNotifs.length).toBe(1);
      // 再次 tick 不会有第二次连续唤醒
      expect((await runtime.tickHeartbeat()).action).toBe("idle");
      expect(sentNotifs.length).toBe(1);

      // 2) 用户勿扰拦住 desk.locked，但紧接着解锁 -> 对立信号自动淘汰旧锁屏暂缓
      clock.advance(45 * 60_000); // 08:16
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: true }),
      });
      currentDeskSample = { idleSec: 20, locked: true, appName: null, source: "local_mac" };
      await runtime.perception.pollDesk();
      await runtime.waitForIdle();

      clock.advance(2 * 60_000); // 08:18 电脑又解锁了
      currentDeskSample = { idleSec: 1, locked: false, appName: "Cursor", source: "local_mac" };
      await runtime.perception.pollDesk();
      await runtime.waitForIdle();

      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: false }),
      });
      const afterUnlockTick = await runtime.tickHeartbeat();
      expect(afterUnlockTick.action).toBe("idle");
      expect(sentNotifs.length).toBe(1);

      // 3) 自设勿扰（12:00-13:00）拦住 routine.low_battery -> 13:01 出勿扰自动补发
      clock.jumpToWallClock(2026, 12, 14, 12, 20, 0);
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "low_battery", batteryPct: 12 }),
      });
      await runtime.waitForIdle();
      expect((await runtime.tickHeartbeat()).action).toBe("idle");

      clock.jumpToWallClock(2026, 12, 14, 13, 1, 0);
      mockModel.queueStream(() => [{ type: "text_delta", delta: "手机快没电啦，记得插上充电器。" }]);
      const dndCatchup = await runtime.tickHeartbeat();
      expect(dndCatchup.action).toBe("trigger_catchup");
      if (dndCatchup.action === "trigger_catchup") {
        expect(dndCatchup.triggerId).toBe("bat");
        expect(dndCatchup.reason).toContain("自设勿扰时段");
      }
      expect(sentNotifs.length).toBe(2);

      // 4) 睡眠窗内拦住新信号后用户主动发了消息 -> 旧暂缓被自动作废，出窗不再重复打扰
      clock.jumpToWallClock(2026, 12, 15, 7, 15, 0);
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up" }),
      });
      await runtime.waitForIdle();
      mockModel.queueStream(() => [{ type: "text_delta", delta: "早呀，我在呢。" }]);
      await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "早，我先找你说话啦", clientMessageId: "c-early" }),
      });
      await runtime.engine.waitForTurnIdle();
      clock.jumpToWallClock(2026, 12, 15, 7, 35, 0);
      expect((await runtime.tickHeartbeat()).action).toBe("idle");
      expect(sentNotifs.length).toBe(2);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("触发唤醒与离线推送遇到 API 返回错误或通道勿扰时的自动退避重试与补发", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-api-retry-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 11, 14, 2, 0, 0), tz); // 2026-12-14 10:00 CST
    const mockModel = new MockChatModel();
    const sentDesktop: NotificationPayload[] = [];
    const webhookPayloads: Array<{ body: unknown; ok: boolean }> = [];
    let webhookShouldFail = true;

    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("webhook.example.test")) {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (webhookShouldFail) {
          webhookPayloads.push({ body, ok: false });
          return new Response("upstream error", { status: 502 });
        }
        webhookPayloads.push({ body, ok: true });
        return new Response("ok", { status: 200 });
      }
      throw new Error(`unexpected fetch url: ${url}`);
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      fetchImpl: fakeFetch,
      desktopSender: async (payload) => {
        sentDesktop.push(payload);
      },
    });

    try {
      const token = "psyber-retry-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-retry-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Test iPhone",
        platform: "ios",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          circadian: { dailyWakeBudget: 10, proactiveEnabled: true },
          perception: { enabled: true, routine: { enabled: true }, logEnabled: true },
          notifications: {
            desktop: { enabled: true },
            webhook: { enabled: true, url: "https://webhook.example.test/hook" },
          },
        }),
      });

      mockModel.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-sched-retry",
          name: "tool_call",
          args: {
            name: "schedule",
            arguments: {
              schedule: {
                triggers: [
                  { id: "woke", on: "routine.woke_up", cooldownMin: 360, note: "道早安" },
                  { id: "bat", on: "routine.low_battery", cooldownMin: 240, note: "提醒插电" },
                ],
              },
              why: "测试 API 错误重试",
            },
          },
        },
      ]);
      mockModel.queueStream(() => [{ type: "text_delta", delta: "好" }]);
      await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "记下规则", clientMessageId: "c-r1" }),
      });
      await runtime.engine.waitForTurnIdle();
      await runtime.waitForIdle();

      // 1) 走出 30m 活跃窗口，10:40 routine.woke_up 与 10:41 routine.low_battery 先后遇 LLM API 503 失败
      clock.advance(40 * 60_000); // 10:40
      for (let i = 0; i < 3; i++) {
        mockModel.queueStream(() => [{ type: "error", code: "PROVIDER_ERROR", message: "503", retryable: true }]);
      }
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up" }),
      });
      await runtime.waitForIdle();

      clock.advance(60_000); // 10:41
      for (let i = 0; i < 3; i++) {
        mockModel.queueStream(() => [{ type: "error", code: "PROVIDER_ERROR", message: "503", retryable: true }]);
      }
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "low_battery", batteryPct: 14 }),
      });
      await runtime.waitForIdle();
      expect(sentDesktop.length).toBe(0);

      // 退避期（2 分钟）内不提前重试
      clock.advance(2 * 60_000); // 10:43
      expect((await runtime.tickHeartbeat()).action).toBe("idle");

      // 满 5 分钟退避后两条失败信号合并为【单次】重试唤醒！desktop 仅收到 1 次，webhook 首轮返回 502 失败
      clock.advance(PENDING_TRIGGER_RETRY_BACKOFF_MS); // 10:48
      mockModel.queueStream(() => [{ type: "text_delta", delta: "刚才卡了一下，现在早安，顺便插电！" }]);
      const retryWake = await runtime.tickHeartbeat();
      expect(retryWake.action).toBe("trigger_catchup");
      if (retryWake.action === "trigger_catchup") {
        expect(retryWake.mergedTriggerIds).toEqual(["woke", "bat"]);
      }
      expect((await runtime.tickHeartbeat()).action).toBe("idle");
      expect(sentDesktop.length).toBe(1);
      expect(webhookPayloads.length).toBe(1);
      expect(webhookPayloads[0]!.ok).toBe(false);

      // 2) webhook 恢复正常：2 分钟内不重投；满 5 分钟退避后仅重投失败的 webhook（desktop 绝不重复发第 2 次）
      webhookShouldFail = false;
      clock.advance(2 * 60_000); // 10:49
      await runtime.tickHeartbeat();
      expect(webhookPayloads.length).toBe(1);

      clock.advance(PENDING_NOTIFICATION_RETRY_BACKOFF_MS); // 10:54
      await runtime.tickHeartbeat();
      expect(sentDesktop.length).toBe(1);
      expect(webhookPayloads.length).toBe(2);
      expect(webhookPayloads[1]!.ok).toBe(true);

      // 3) 离线推送被 user_undisturbed 挡住时，关闭勿扰后在 tickHeartbeat 中补发（不重复触发模型）
      clock.advance(7 * 60 * 60_000); // 17:54（过 6h 冷却）
      // 模拟模型生成回复期间用户刚点开勿扰，导致 notifications.notify 命中 user_undisturbed
      mockModel.queueStream(async function* () {
        await runtime.app.request("/api/v1/user-status", {
          method: "PATCH",
          headers,
          body: JSON.stringify({ undisturbed: true }),
        });
        yield { type: "text_delta", delta: "晚安前打个招呼。" };
      });
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up" }),
      });
      await runtime.waitForIdle();
      // 勿扰期间通知被抑制
      expect(sentDesktop.length).toBe(1);
      expect(webhookPayloads.length).toBe(2);

      // 用户关掉勿扰后，tickHeartbeat 补发该离线通知
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: false }),
      });
      await runtime.tickHeartbeat();
      expect(sentDesktop.length).toBe(2);
      expect(webhookPayloads.length).toBe(3);
      expect(webhookPayloads[2]!.ok).toBe(true);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }, 15_000);

  test("审查回归：前台建连后离开立即取消待发通知、满 3 次重试不提前夹带、且并发新消息/新信号不被失败回写覆盖", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-trigger-review-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 11, 14, 2, 0, 0), tz); // 10:00 CST
    const mockModel = new MockChatModel();
    const sentDesktop: NotificationPayload[] = [];

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      desktopSender: async (payload) => {
        sentDesktop.push(payload);
      },
    });

    try {
      const token = "psyber-review-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-review-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Test iPhone",
        platform: "ios",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          circadian: { dailyWakeBudget: 10, proactiveEnabled: true },
          perception: { enabled: true, routine: { enabled: true }, desk: { enabled: true } },
          notifications: { desktop: { enabled: true } },
        }),
      });

      mockModel.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-sched-rev",
          name: "tool_call",
          args: {
            name: "schedule",
            arguments: {
              schedule: {
                triggers: [
                  { id: "woke", on: "routine.woke_up", cooldownMin: 30, note: "道早安" },
                  { id: "bat", on: "routine.low_battery", cooldownMin: 30, note: "插电" },
                ],
              },
              why: "审查回归",
            },
          },
        },
      ]);
      mockModel.queueStream(() => [{ type: "text_delta", delta: "记下了。" }]);
      await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "设定规则", clientMessageId: "c-rev-1" }),
      });
      await runtime.engine.waitForTurnIdle();
      await runtime.waitForIdle();

      // 1) 勿扰拦截离线推送 -> 期间前台 SSE 建连又断连 -> 关勿扰后绝不补发
      clock.advance(40 * 60_000); // 10:40
      mockModel.queueStream(async function* () {
        await runtime.app.request("/api/v1/user-status", {
          method: "PATCH",
          headers,
          body: JSON.stringify({ undisturbed: true }),
        });
        yield { type: "text_delta", delta: "早安！" };
      });
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up" }),
      });
      await runtime.waitForIdle();
      expect(sentDesktop.length).toBe(0);

      // 模拟前台打开 App 订阅 SSE 随后关闭离开（tickHeartbeat 尚未运行）
      const unsubFg = runtime.sse.subscribe(() => {}, { foreground: true });
      unsubFg();
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: false }),
      });
      await runtime.tickHeartbeat();
      expect(sentDesktop.length).toBe(0);

      // 用户发一句消息重置未回计数，然后走出 30m 活跃窗口
      mockModel.queueStream(() => [{ type: "text_delta", delta: "收到。" }]);
      await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "继续", clientMessageId: "c-rev-2" }),
      });
      await runtime.engine.waitForTurnIdle();
      await runtime.waitForIdle();

      // 2) woke 遇 API 失败进 5m 退避；1m 后 bat 在睡眠窗/勿扰外立即到期，绝不夹带尚在退避的 woke；且 woke 完整享 3 次重试
      clock.advance(40 * 60_000); // 11:20
      mockModel.queueStream(() => [{ type: "error", code: "PROVIDER_ERROR", message: "502", retryable: false }]);
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up" }),
      });
      await runtime.waitForIdle();

      // 11:21 在睡眠窗中入队 bat 后立刻出窗，触发 bat；woke 的 nextRetryAt 在 11:25，不应被提前夹带
      clock.advance(60_000); // 11:21
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: true }),
      });
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "low_battery", batteryPct: 12 }),
      });
      await runtime.waitForIdle();
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: false }),
      });
      mockModel.queueStream(() => [{ type: "text_delta", delta: "去插电。" }]);
      const batRes = await runtime.tickHeartbeat();
      expect(batRes.action).toBe("trigger_catchup");
      if (batRes.action === "trigger_catchup") {
        expect(batRes.triggerId).toBe("bat");
        expect(batRes.mergedTriggerIds).toBeUndefined();
      }
      expect(sentDesktop.length).toBe(1);

      // woke 第 1、2 次重试均失败，第 3 次重试（11:35）仍保留并成功送达
      for (const mins of [4, 5]) {
        clock.advance(mins * 60_000);
        mockModel.queueStream(() => [{ type: "error", code: "PROVIDER_ERROR", message: "502", retryable: false }]);
        expect((await runtime.tickHeartbeat()).action).toBe("idle");
      }
      clock.advance(5 * 60_000); // 第 3 次重试到期
      mockModel.queueStream(() => [{ type: "text_delta", delta: "第3次重试终于早安！" }]);
      const thirdRetry = await runtime.tickHeartbeat();
      expect(thirdRetry.action).toBe("trigger_catchup");
      if (thirdRetry.action === "trigger_catchup") {
        expect(thirdRetry.triggerId).toBe("woke");
      }
      expect(sentDesktop.length).toBe(2);

      // 用户发消息重置未回计数后再测并发新信号覆盖防护
      mockModel.queueStream(() => [{ type: "text_delta", delta: "好。" }]);
      await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "收到早安", clientMessageId: "c-rev-3" }),
      });
      await runtime.engine.waitForTurnIdle();
      await runtime.waitForIdle();

      // 3) 补发唤醒期间若同 rule 新信号到达且本轮失败，旧信号失败回写绝不覆盖新信号
      clock.advance(60 * 60_000); // 过 30m 冷却与活跃窗口
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: true }),
      });
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "low_battery", batteryPct: 15 }),
      });
      await runtime.waitForIdle();
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: false }),
      });

      // 在 catchup 执行期间推进时钟并上报更新的 8% 低电信号（走 wake_in_flight 入队），随后旧轮失败
      let sentNewer = false;
      mockModel.queueStream(async function* () {
        if (!sentNewer) {
          sentNewer = true;
          clock.advance(11 * 60_000);
          await runtime.app.request("/api/v1/perception/report", {
            method: "POST",
            headers,
            body: JSON.stringify({ sensor: "routine", value: "low_battery", batteryPct: 8 }),
          });
        }
        yield { type: "error", code: "PROVIDER_ERROR", message: "502", retryable: false };
      });
      expect((await runtime.tickHeartbeat()).action).toBe("idle");

      // 新信号（8%）仍保留在队中且 nextRetryAt 为入队时刻，立即 tick 即可命中并带上 8% 摘要
      mockModel.queueStream(() => [{ type: "text_delta", delta: "只剩 8% 啦！" }]);
      const newerCatchup = await runtime.tickHeartbeat();
      expect(newerCatchup.action).toBe("trigger_catchup");
      if (newerCatchup.action === "trigger_catchup") {
        expect(newerCatchup.reason).toContain("8%");
      }
      expect(sentDesktop.length).toBe(3);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }, 15_000);

  test("校准修复回归：全年等价时区防抖、起床自动清理旧勿扰、城市地理编码与天气重试、高频 ephemeral 拦截日志节流", async () => {
    // 1) 全年等价时区判定：无夏令时同偏移（Shanghai/Taipei）等价；冬季同偏移但夏令时规则不同（Phoenix/Denver）不等价
    const winterMs = Date.UTC(2026, 11, 16, 12, 0, 0);
    expect(areTimeZonesEquivalent("Asia/Shanghai", "Asia/Taipei", winterMs)).toBe(true);
    expect(areTimeZonesEquivalent("America/Phoenix", "America/Denver", winterMs)).toBe(false);

    // 2) 双语/斜杠分隔城市名（如 "Chongqing / 重庆"）优先拆分检索；逗号层级名（如 "Portland, OR"）先查完整串不丢限定词
    const requestedUrls: string[] = [];
    const geoFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("name=Chongqing")) {
        return new Response(
          JSON.stringify({ results: [{ name: "重庆", latitude: 29.563, longitude: 106.551 }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("name=Portland%2C%20OR")) {
        return new Response(
          JSON.stringify({ results: [{ name: "Portland", latitude: 45.523, longitude: -122.676 }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const geo = await geocodeWeatherCity("Chongqing / 重庆", geoFetch);
    expect(geo).toEqual({
      cityKey: "chongqing / 重庆",
      label: "重庆",
      latitude: 29.56,
      longitude: 106.55,
    });
    expect(requestedUrls.length).toBe(1);

    const commaGeo = await geocodeWeatherCity("Portland, OR", geoFetch);
    expect(commaGeo).toEqual({
      cityKey: "portland, or",
      label: "Portland",
      latitude: 45.52,
      longitude: -122.68,
    });
    expect(requestedUrls[1]).toContain("name=Portland%2C%20OR");

    // 3) 天气预报请求瞬时 502/异常时退避重试 1 次，400 客户端错误不重试
    let retryCalls = 0;
    const retry502Fetch = (async () => {
      retryCalls += 1;
      if (retryCalls === 1) return new Response("bad gateway", { status: 502 });
      return new Response(
        JSON.stringify({ current: { time: "2026-12-16T20:00", temperature_2m: 15, weather_code: 0 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const retrySnap = await fetchOpenMeteoWeather({
      cfg: { enabled: true, city: "上海", latitude: 31.23, longitude: 121.47, pollIntervalMin: 45, tempSwingThresholdC: 6 },
      cachedGeo: null,
      nowMs: winterMs,
      fetchImpl: retry502Fetch,
      fetchAqi: false,
    });
    expect(retryCalls).toBe(2);
    expect(retrySnap?.temperatureC).toBe(15);

    let badReqCalls = 0;
    const bad400Fetch = (async () => {
      badReqCalls += 1;
      return new Response("bad request", { status: 400 });
    }) as unknown as typeof fetch;
    const badSnap = await fetchOpenMeteoWeather({
      cfg: { enabled: true, city: "上海", latitude: 31.23, longitude: 121.47, pollIntervalMin: 45, tempSwingThresholdC: 6 },
      cachedGeo: null,
      nowMs: winterMs,
      fetchImpl: bad400Fetch,
      fetchAqi: false,
    });
    expect(badReqCalls).toBe(1);
    expect(badSnap).toBeNull();

    // 4) Runtime 端到端验证：同偏移时区、起床清旧 phone focus（含 <2h 保护）、ephemeral trigger_blocked 日志节流
    const dataDir = path.join(os.tmpdir(), `psyber-calib-fix-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(winterMs, tz); // 2026-12-16 20:00 CST
    const currentDeskSample: DeskSample = {
      idleSec: 5,
      locked: false,
      appName: "Cursor",
      source: "local_mac",
    };

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      deskSampler: async () => currentDeskSample,
    });

    try {
      const token = "psyber-calib-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-calib-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Calib iPhone",
        platform: "ios",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          perception: {
            enabled: true,
            desk: { enabled: true, pollIntervalSec: 60, idleThresholdMin: 5, streakGraceMin: 10 },
            phone: { enabled: true },
            routine: { enabled: true },
            ambient: { enabled: true, region: "CN", autoSyncTimezone: true },
            logEnabled: true,
          },
        }),
      });

      // 同 UTC+8 偏移（Asia/Shanghai -> Asia/Taipei）不触发 ambient.timezone_changed 且不改 config.timezone
      const sameOffsetRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "timezone", value: "Asia/Taipei" }),
      });
      expect(sameOffsetRes.status).toBe(200);
      const sameOffsetJson = (await sameOffsetRes.json()) as { changed: boolean; events: unknown[] };
      expect(sameOffsetJson.changed).toBe(false);
      expect(sameOffsetJson.events).toEqual([]);
      expect(runtime.config.timezone).toBe("Asia/Shanghai");

      // 跨偏移时区（Asia/Tokyo, UTC+9）仍正常触发
      const diffOffsetRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "timezone", value: "Asia/Tokyo" }),
      });
      const diffOffsetJson = (await diffOffsetRes.json()) as {
        changed: boolean;
        events: Array<{ eventType: string }>;
      };
      expect(diffOffsetJson.changed).toBe(true);
      expect(diffOffsetJson.events.map((e) => e.eventType)).toEqual(["ambient.timezone_changed"]);
      expect(runtime.config.timezone).toBe("Asia/Tokyo");

      // 刚开启的手机专注模式（< 2 小时）遇到 routine.woke_up 不应被误清
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "phone", value: "dnd" }),
      });
      expect(runtime.perception.renderContextLine({ activeChatRecent: false })).toContain("手机：勿扰");

      clock.advance(30 * 60_000);
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up" }),
      });
      expect(runtime.perception.getSnapshot().phone?.focus).toBe("dnd");

      // 超过 2 小时后次晨 routine.woke_up 自动静默归位为 off
      clock.advance(4 * 3600_000);
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "routine", value: "woke_up" }),
      });
      expect(runtime.perception.getSnapshot().phone?.focus).toBe("off");
      expect(runtime.perception.renderContextLine({ activeChatRecent: false }) ?? "").not.toContain("手机：勿扰");

      // ephemeral 信号（desk.active_streak）连续被同一护栏拦截时：30 分钟内仅记 1 条、换原因立即记、过 30 分钟后恢复记录
      runtime.events.setCursor(
        "schedule:resident",
        JSON.stringify({
          schedule: {
            daily: [],
            alarms: [],
            dnd: [],
            triggers: [
              { id: "streak-5m", on: "desk.active_streak", match: { minMinutes: 5 }, cooldownMin: 60, note: "连续活跃" },
            ],
          },
          why: "测试节流",
          updatedAt: clock.now(),
        }),
      );
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ undisturbed: true }),
      });
      await runtime.perception.pollDesk();
      for (let i = 0; i < 6; i++) {
        clock.advance(2 * 60_000); // 2, 4, 6, 8, 10, 12 分钟（第 3~6 次均触发 desk.active_streak）
        await runtime.perception.pollDesk();
      }
      // 切换 blockReason（关门）不受 user_undisturbed 节流键影响，立即记 1 条 door_closed
      runtime.config.door = { state: "closed", note: "暂闭", updatedAt: clock.now() };
      clock.advance(2 * 60_000);
      await runtime.perception.pollDesk();
      // 恢复开门并跨过 30 分钟冷却，再触发一次 user_undisturbed 应记录第 2 条
      runtime.config.door = { state: "open", note: null, updatedAt: clock.now() };
      for (let i = 0; i < 5; i++) {
        clock.advance(6 * 60_000); // 每次 6m <= streakGraceMin(10m)，合计 30m 保持连续活跃并跨过 30m 日志冷却
        await runtime.perception.pollDesk();
      }
      await runtime.waitForIdle();

      const logText = await fs.readFile(path.join(dataDir, "logs", "perception.jsonl"), "utf8");
      const blockedEntries = logText
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { kind?: string; triggerId?: string; blockReason?: string })
        .filter((e) => e.kind === "trigger_blocked" && e.triggerId === "streak-5m");
      expect(blockedEntries.filter((e) => e.blockReason === "user_undisturbed").length).toBe(2);
      expect(blockedEntries.filter((e) => e.blockReason === "door_closed").length).toBe(1);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Slice 1：桌面应用分类扩充与余光行展示具体 appName（仍过滤 Psyber 自身）", async () => {
    // 1) 扩充后的常见 macOS 应用分类
    expect(classifyDeskApp("Claude")).toBe("coding");
    expect(classifyDeskApp("Ghostty")).toBe("coding");
    expect(classifyDeskApp("Docker Desktop")).toBe("coding");
    expect(classifyDeskApp("Mail")).toBe("chat");
    expect(classifyDeskApp("Feishu")).toBe("chat");
    expect(classifyDeskApp("Dia")).toBe("browser");
    expect(classifyDeskApp("Apple Books")).toBe("writing");
    expect(classifyDeskApp("DaVinci Resolve")).toBe("media");
    expect(classifyDeskApp("Steam")).toBe("media");
    expect(classifyDeskApp("Raycast")).toBe("other");

    // 2) PerceptionHub.renderContextLine 透出具体 appName，other 不再是黑盒，Psyber 自身热聊仍静默
    const dataDir = path.join(os.tmpdir(), `psyber-appname-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 11, 16, 6, 0, 0), tz); // 14:00 CST
    let sample: DeskSample = { idleSec: 5, locked: false, appName: "Cursor", source: "local_mac" };
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      deskSampler: async () => sample,
    });
    try {
      const token = "psyber-appname-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-appname",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          perception: {
            enabled: true,
            desk: { enabled: true, pollIntervalSec: 60, idleThresholdMin: 5, streakGraceMin: 10 },
          },
        }),
      });

      await runtime.perception.pollDesk();
      expect(runtime.perception.renderContextLine({ activeChatRecent: false })).toContain("开发 · Cursor");

      sample = { idleSec: 5, locked: false, appName: "CustomTool", source: "local_mac" };
      clock.advance(2 * 60_000);
      await runtime.perception.pollDesk();
      const otherLine = runtime.perception.renderContextLine({ activeChatRecent: false }) ?? "";
      expect(otherLine).toContain("CustomTool");
      expect(otherLine).not.toContain("其他 ·");

      sample = { idleSec: 5, locked: false, appName: "Psyber", source: "local_mac" };
      clock.advance(2 * 60_000);
      await runtime.perception.pollDesk();
      expect(runtime.perception.renderContextLine({ activeChatRecent: true })).toBeNull();
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Slice 2：presence 端内活动（reading/writing/listening）上报、余光透出、与 music 去重及生命周期清理", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-inapp-act-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 11, 16, 7, 0, 0), tz); // 15:00 CST
    const sample: DeskSample = { idleSec: 3, locked: false, appName: "Psyber", source: "local_mac" };
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      deskSampler: async () => sample,
    });
    try {
      const token = "psyber-inapp-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-inapp",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          perception: {
            enabled: true,
            desk: { enabled: true, pollIntervalSec: 60, idleThresholdMin: 5, streakGraceMin: 10 },
            music: { enabled: true, includeTrackInfo: true },
            presence: { enabled: true },
          },
        }),
      });

      // 桌面活跃在 Psyber 时，端内 reading 依然在余光中透出，且剥离多余书名号
      await runtime.perception.pollDesk();
      const readRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({
          sensor: "presence",
          value: "active",
          platform: "macos",
          activity: "reading",
          activityDetail: "《三体》",
        }),
      });
      expect(readRes.status).toBe(200);
      expect(runtime.perception.renderContextLine({ activeChatRecent: false })).toContain(
        "在 Psyber 内：正在看书《三体》",
      );

      // 不带 activity 字段的保活 presence 心跳保留已有端内活动
      clock.advance(2 * 60_000);
      const keepRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "presence", value: "active", platform: "macos" }),
      });
      expect(keepRes.status).toBe(200);
      expect(runtime.perception.getSnapshot().presence?.activity).toBe("reading");
      expect(runtime.perception.getSnapshot().presence?.activityDetail).toBe("《三体》");

      // writing（书桌/抽屉）
      const writeRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({
          sensor: "presence",
          value: "active",
          platform: "macos",
          activity: "writing",
          activityDetail: "书桌",
        }),
      });
      expect(writeRes.status).toBe(200);
      expect(runtime.perception.renderContextLine({ activeChatRecent: false })).toContain(
        "在 Psyber 内：正在书桌写东西",
      );

      // listening 在无 music 快照时展示，在 music 正在播放时自动去重
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({
          sensor: "presence",
          value: "active",
          platform: "macos",
          activity: "listening",
          activityDetail: "夜曲",
        }),
      });
      expect(runtime.perception.renderContextLine({ activeChatRecent: false })).toContain(
        "在 Psyber 内：正在听歌（夜曲）",
      );

      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "music", value: "playing", title: "夜曲" }),
      });
      const dedupLine = runtime.perception.renderContextLine({ activeChatRecent: false }) ?? "";
      expect(dedupLine).toContain("听歌：《夜曲》");
      expect(dedupLine).not.toContain("在 Psyber 内：正在听歌");

      // activity: null 清空端内活动；background 也会清空；非法值返回 400
      const clearRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "presence", value: "active", platform: "macos", activity: null }),
      });
      expect(clearRes.status).toBe(200);
      expect(runtime.perception.getSnapshot().presence?.activity).toBeNull();

      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({
          sensor: "presence",
          value: "active",
          platform: "macos",
          activity: "reading",
          activityDetail: "活着",
        }),
      });
      await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({ sensor: "presence", value: "background", platform: "macos" }),
      });
      expect(runtime.perception.getSnapshot().presence?.activity).toBeNull();
      expect(runtime.perception.getSnapshot().presence?.activityDetail).toBeNull();

      const badRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers,
        body: JSON.stringify({
          sensor: "presence",
          value: "active",
          platform: "macos",
          activity: "gaming",
        }),
      });
      expect(badRes.status).toBe(400);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("未分类桌面应用发现、用户自定义分类映射与账本清空边界", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-unclassified-desk-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 7, 1, 6, 0, 0), tz);
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });
    try {
      const token = "psyber-unclassified-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-unclassified",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      const enableRes = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          perception: {
            enabled: true,
            desk: { enabled: true },
          },
        }),
      });
      expect(enableRes.status).toBe(200);

      // 1. 系统进程（Finder）与单次误切（OneShotApp）不进入待分类清单；命中 >= 2 次的未知应用才出现
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Finder" });
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Finder" });
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "OneShotApp" });
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "MyNicheCAD" });
      clock.advance(60_000);
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "MyNicheCAD" });
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "NoiseTool" });
      clock.advance(60_000);
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "NoiseTool" });

      const ledger1 = runtime.perception.getLedger();
      const names1 = (ledger1.unclassifiedDeskApps ?? []).map((a) => a.appName);
      expect(names1).toEqual(["NoiseTool", "MyNicheCAD"]);

      // 2. 通过 PATCH /api/v1/settings 保存自定义分类（含 other 忽略），两项均从待分类清单消失，且后续采样按自定义分类生效
      const patchRes = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          perception: {
            desk: {
              appCategories: {
                MyNicheCAD: "coding",
                NoiseTool: "other",
              },
            },
          },
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchBody = (await patchRes.json()) as {
        settings: { perception: { desk: { appCategories?: Record<string, string> } } };
      };
      expect(patchBody.settings.perception.desk.appCategories).toEqual({
        MyNicheCAD: "coding",
        NoiseTool: "other",
      });

      const ledger2 = runtime.perception.getLedger();
      expect(ledger2.unclassifiedDeskApps ?? []).toEqual([]);

      clock.advance(60_000);
      await runtime.perception.ingestDeskSample({
        idleSec: 0,
        locked: false,
        appName: "mynichecad",
        category: "other",
      });
      expect(runtime.perception.getSnapshot().desk?.category).toBe("coding");

      // 3. 清空 desk 账本应清空待分类清单，但保留用户已确认的 appCategories
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "AnotherApp" });
      clock.advance(60_000);
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "AnotherApp" });
      expect((runtime.perception.getLedger().unclassifiedDeskApps ?? []).map((a) => a.appName)).toEqual([
        "AnotherApp",
      ]);

      await runtime.perception.clearLedger("desk");
      expect(runtime.perception.getLedger().unclassifiedDeskApps ?? []).toEqual([]);
      expect(runtime.config.perception?.desk?.appCategories).toEqual({
        MyNicheCAD: "coding",
        NoiseTool: "other",
      });

      // 4. 非法分类值被 400 拦截
      const badPatch = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          perception: {
            desk: {
              appCategories: { Foo: "invalid_cat" },
            },
          },
        }),
      });
      expect(badPatch.status).toBe(400);

      // 5. 大小写仅不同的重复键自动去重，不留幽灵旧键
      const dupPatch = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          perception: {
            desk: {
              appCategories: {
                MyNicheCAD: "writing",
                mynichecad: "coding",
              },
            },
          },
        }),
      });
      expect(dupPatch.status).toBe(200);
      expect(runtime.config.perception?.desk?.appCategories).toEqual({
        mynichecad: "coding",
      });

      // 6. dominantCategory 为 other 时，短暂切到 Safari/Finder 不应把 Safari/Finder 写成主要活动
      for (let i = 0; i < 6; i++) {
        clock.advance(60_000);
        await runtime.perception.ingestDeskSample({
          idleSec: 0,
          locked: false,
          appName: "UnmappedApp",
        });
      }
      clock.advance(60_000);
      const safariSigs = await runtime.perception.ingestDeskSample({
        idleSec: 0,
        locked: false,
        appName: "Safari",
      });
      const streakAfterSafari = safariSigs.find((s) => s.eventType === "desk.active_streak");
      expect(streakAfterSafari).toBeDefined();
      expect(streakAfterSafari!.summary).toContain("主要为其他");
      expect(streakAfterSafari!.summary).not.toContain("Safari");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：desk.idle 与 desk.locked 60 分钟共享离桌冷却，及中文内置应用与活动监视器过滤", () => {
    const nowMs = Date.UTC(2026, 11, 19, 9, 35, 0); // 17:35 CST
    const record = {
      schedule: {
        daily: [],
        alarms: [],
        dnd: [],
        triggers: [
          { id: "idle_rule", on: "desk.idle" as const, cooldownMin: 240, note: "空闲独处" },
          { id: "lock_rule", on: "desk.locked" as const, cooldownMin: 240, note: "锁屏独处" },
        ],
      },
      why: "test",
      updatedAt: nowMs - 3600_000,
    };

    // 1) desk.idle 4 分钟前刚触发过，desk.locked 应命中共享冷却而跳过
    const dec1 = evaluateMatchingTriggers({
      record,
      firedKeys: { "trigger:idle_rule": nowMs - 4 * 60_000 },
      signal: { eventType: "desk.locked", summary: "电脑刚锁屏", at: nowMs },
      nowMs,
      timeZone: "Asia/Shanghai",
    });
    expect(dec1).toHaveLength(1);
    expect(dec1[0]?.matched).toBe(false);
    expect(dec1[0]?.skipReason).toBe("desk_away_shared_cooldown");

    // 2) 超过 60 分钟共享窗口后恢复匹配
    const dec2 = evaluateMatchingTriggers({
      record,
      firedKeys: { "trigger:idle_rule": nowMs - 61 * 60_000 },
      signal: { eventType: "desk.locked", summary: "电脑刚锁屏", at: nowMs },
      nowMs,
      timeZone: "Asia/Shanghai",
    });
    expect(dec2).toHaveLength(1);
    expect(dec2[0]?.matched).toBe(true);

    // 3) 内置中文应用分类与系统工具忽略表
    expect(classifyDeskApp("终端")).toBe("coding");
    expect(classifyDeskApp("哔哩哔哩")).toBe("media");
    expect(classifyDeskApp("腾讯视频")).toBe("media");
    expect(classifyDeskApp("爱奇艺")).toBe("media");
    expect(isSystemIgnoredDeskApp("活动监视器")).toBe(true);
    expect(isSystemIgnoredDeskApp("Activity Monitor")).toBe(true);
  });

  test("优化回归：真实键鼠输入时间断链、coding↔media 满 3 分钟切段与标签不发生错配", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-desk-opt-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 11, 29, 2, 0, 0), tz); // 10:00 CST
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });
    try {
      const token = "psyber-desk-opt-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-desk-opt",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          perception: {
            enabled: true,
            desk: {
              enabled: true,
              localFallback: false,
              pollIntervalSec: 60,
              idleThresholdMin: 5,
              streakGraceMin: 10,
            },
          },
        }),
      });

      // 1) lastActiveAt 按真实键鼠输入时刻记录：10:04:50 时 idleSec=290 -> lastActiveAt 仍是 10:00:00
      //    10:12:00 回来时真离桌 12m > streakGraceMin(10m)，必须重置连续活跃而不是被拼成不断链
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Cursor" });
      clock.advance(4 * 60_000 + 50_000); // 10:04:50
      await runtime.perception.ingestDeskSample({ idleSec: 290, locked: false, appName: "Cursor" });
      expect(runtime.perception.getSnapshot().desk?.lastActiveAt).toBe(
        Date.UTC(2026, 11, 29, 2, 0, 0),
      );
      clock.advance(7 * 60_000 + 10_000); // 10:12:00（距 10:00 已满 12 分钟）
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Cursor" });
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(0);

      // 2) 开发 20 分钟后短暂切 IINA 1 分钟不切段，且上下文不渲染错配「开发 · IINA」
      for (let i = 0; i < 20; i++) {
        clock.advance(60_000);
        await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Cursor" });
      }
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(20);

      clock.advance(60_000); // 10:33 切 IINA 第 0m（开始观察 pendingMediaSinceAt）
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "IINA" });
      const ctxBriefSwitch = runtime.perception.renderContextLine({ activeChatRecent: false });
      expect(ctxBriefSwitch).toContain("主要为开发 · 当前影音 IINA");
      expect(ctxBriefSwitch).not.toContain("开发 · IINA");
      expect(runtime.perception.getSnapshot().desk?.dominantCategory).toBe("coding");

      // 切回 Cursor 取消切段
      clock.advance(60_000);
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Cursor" });
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(22);
      expect(runtime.perception.getSnapshot().desk?.pendingMediaSinceAt).toBeNull();

      // 3) 持续切到 IINA 满 3 分钟后切段：前一段 coding 定格到 lastBusyMin，新段从影音起算并使用中性表述
      clock.advance(60_000); // t0 = 10:35
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "IINA" });
      clock.advance(2 * 60_000); // 10:37（2m，尚未切段）
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "IINA" });
      expect(runtime.perception.getSnapshot().desk?.dominantCategory).toBe("coding");

      clock.advance(60_000); // 10:38（3m，正式切段）
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "IINA" });
      expect(runtime.perception.getSnapshot().desk?.dominantCategory).toBe("media");
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(3);
      expect(runtime.perception.getSnapshot().desk?.lastBusyMin).toBe(23);

      // 继续看剧到 10 分钟，desk.active_streak 和 renderContextLine 都采用中性影音措辞
      clock.advance(7 * 60_000); // 10:45
      const mediaSigs = await runtime.perception.ingestDeskSample({
        idleSec: 0,
        locked: false,
        appName: "IINA",
      });
      const mediaStreak = mediaSigs.find((s) => s.eventType === "desk.active_streak");
      expect(mediaStreak?.minutes).toBe(10);
      expect(mediaStreak?.summary).toContain("影音娱乐已持续约 10 分钟");
      expect(mediaStreak?.summary).not.toContain("（影音）");
      expect(mediaStreak?.summary).not.toContain("连续使用电脑");
      const mediaCtx = runtime.perception.renderContextLine({ activeChatRecent: false });
      expect(mediaCtx).toContain("桌面：影音约 10 分钟（IINA）");
      expect(mediaCtx).not.toContain("连续活跃");

      // 3b) 影音段锁屏不抬高 lastBusyMin，且 desk.locked 不把上一段 coding 的 fromBusyMin 错配给 media
      const lockDuringMedia = await runtime.perception.ingestDeskSample({
        idleSec: 0,
        locked: true,
        appName: null,
      });
      const mediaLockSig = lockDuringMedia.find((s) => s.eventType === "desk.locked");
      expect(mediaLockSig?.dominantCategory).toBe("media");
      expect(mediaLockSig?.fromBusyMin).toBe(0);
      expect(mediaLockSig?.summary).toBe("电脑刚锁屏");
      expect(runtime.perception.getSnapshot().desk?.lastBusyMin).toBe(23);

      // 3c) 混合段（已有旧 lastBusyEndedAt）短暂空闲不超过 lastActiveAt + 3*grace 时不得被提前清空
      clock.advance(21 * 60_000); // 11:06（距 10:24 lastBusyEndedAt 已超 30m，距 10:45 lastActiveAt 为 21m）
      await runtime.perception.ingestDeskSample({
        idleSec: 1260,
        locked: true,
        appName: null,
      });
      expect(runtime.perception.getSnapshot().desk?.streakStartedAt).not.toBeNull();
      expect(runtime.perception.getSnapshot().desk?.dominantCategory).toBe("media");

      // 恢复到新的 coding 段，随后验证：
      // - 未分类应用（other）不渲染错配的「开发 · 应用名」
      // - coding -> media 后短暂 idle 再回 media，不续接旧 coding 也不覆盖 lastBusyMin
      clock.advance(10 * 60_000); // 11:16（距 10:45 已超 30m）
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Cursor" });
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(0);
      for (let i = 0; i < 12; i++) {
        clock.advance(60_000);
        await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Cursor" });
      }
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(12); // 11:28
      await runtime.perception.ingestDeskSample({
        idleSec: 0,
        locked: false,
        appName: "CustomUnclassifiedApp",
        category: "other",
      });
      const otherCtx = runtime.perception.renderContextLine({ activeChatRecent: false });
      expect(otherCtx).toContain("主要为开发 · 当前 CustomUnclassifiedApp");
      expect(otherCtx).not.toContain("开发 · CustomUnclassifiedApp");

      // 回到 Cursor（11:29），先验证转入 idle 时 lastBusyMin 不被空闲前等待虚抬（11:16–11:29 = 13m，而非含空闲的 17m）
      clock.advance(60_000); // 11:29
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Cursor" });
      clock.advance(4 * 60_000 + 50_000); // 11:33:50（idleSec=290，仍 active，lastActiveAt=11:29）
      await runtime.perception.ingestDeskSample({ idleSec: 290, locked: false, appName: "Cursor" });
      clock.advance(10_000); // 11:34（idleSec=300 -> idle）
      await runtime.perception.ingestDeskSample({ idleSec: 300, locked: false, appName: "Cursor" });
      expect(runtime.perception.getSnapshot().desk?.lastBusyMin).toBe(13);

      // 11:35（距 11:29 仅 6m <= 10m grace）从 idle 直接切到 IINA：立即开新影音段且不覆盖 lastBusyMin
      clock.advance(60_000); // 11:35
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "IINA" });
      expect(runtime.perception.getSnapshot().desk?.dominantCategory).toBe("media");
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(0);
      expect(runtime.perception.getSnapshot().desk?.lastBusyMin).toBe(13);
      clock.advance(3 * 60_000); // 11:38
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "IINA" });
      expect(runtime.perception.getSnapshot().desk?.dominantCategory).toBe("media");
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(3);
      expect(runtime.perception.getSnapshot().desk?.lastBusyMin).toBe(13);

      // 4) 从影音切回 Cursor 满 3 分钟后重新开启一段 coding 计时，且 lastBusyMin 保持 13
      clock.advance(60_000); // 11:39
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Cursor" });
      clock.advance(3 * 60_000); // 11:42
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "Cursor" });
      expect(runtime.perception.getSnapshot().desk?.dominantCategory).toBe("coding");
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(3);
      expect(runtime.perception.getSnapshot().desk?.lastBusyMin).toBe(13);

      // 4b) coding 中切到 IINA 不满 3 分钟就锁屏，再解锁回 IINA 时不续接旧 coding 也不覆盖 lastBusyMin
      clock.advance(60_000); // 11:43（pendingMediaSinceAt = 11:43）
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "IINA" });
      clock.advance(60_000); // 11:44（锁屏定格 lastBusyMin = 5）
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: true, appName: null });
      expect(runtime.perception.getSnapshot().desk?.lastBusyMin).toBe(5);
      clock.advance(60_000); // 11:45（解锁直回 IINA）
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "IINA" });
      expect(runtime.perception.getSnapshot().desk?.dominantCategory).toBe("media");
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(0);
      expect(runtime.perception.getSnapshot().desk?.lastBusyMin).toBe(5);
      clock.advance(3 * 60_000); // 11:48
      await runtime.perception.ingestDeskSample({ idleSec: 0, locked: false, appName: "IINA" });
      expect(runtime.perception.getSnapshot().desk?.dominantCategory).toBe("media");
      expect(runtime.perception.getSnapshot().desk?.activeStreakMin).toBe(3);
      expect(runtime.perception.getSnapshot().desk?.lastBusyMin).toBe(5);

      // 5) 纯影音段（从未写入 lastBusyEndedAt）在长时间空闲/锁屏后同样清理残留的连续计数
      const mediaOnlyDataDir = path.join(os.tmpdir(), `psyber-media-clean-${crypto.randomUUID()}`);
      const mediaOnlyClock = new VirtualClock(Date.UTC(2026, 11, 29, 2, 0, 0), "Asia/Shanghai");
      const mediaOnlyToken = "tok-media-only";
      const mediaOnlyRuntime = await bootPsyberRuntime({
        dataDir: mediaOnlyDataDir,
        clock: mediaOnlyClock,
        chatModel: new MockChatModel(),
        startHeartbeatTimer: false,
        catchUpMissedBedtime: false,
      });
      try {
        mediaOnlyRuntime.config.auth.devices.push({
          deviceId: "mac-1",
          deviceName: "Mac",
          platform: "macos",
          tokenHash: hashBearerToken(mediaOnlyToken),
          createdAt: mediaOnlyClock.now(),
          lastSeenAt: mediaOnlyClock.now(),
        });
        await saveConfig(mediaOnlyDataDir, mediaOnlyRuntime.config);
        await mediaOnlyRuntime.app.request("/api/v1/settings", {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${mediaOnlyToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            perception: {
              enabled: true,
              desk: {
                enabled: true,
                localFallback: false,
                pollIntervalSec: 60,
                idleThresholdMin: 5,
                streakGraceMin: 10,
              },
            },
          }),
        });
        await mediaOnlyRuntime.perception.ingestDeskSample({
          idleSec: 0,
          locked: false,
          appName: "IINA",
        });
        expect(mediaOnlyRuntime.perception.getSnapshot().desk?.dominantCategory).toBe("media");
        expect(mediaOnlyRuntime.perception.getSnapshot().desk?.lastBusyEndedAt).toBeNull();
        expect(mediaOnlyRuntime.perception.getSnapshot().desk?.streakStartedAt).not.toBeNull();

        mediaOnlyClock.advance(31 * 60_000);
        await mediaOnlyRuntime.perception.ingestDeskSample({
          idleSec: 1860,
          locked: true,
          appName: null,
        });
        expect(mediaOnlyRuntime.perception.getSnapshot().desk?.streakStartedAt).toBeNull();
        expect(mediaOnlyRuntime.perception.getSnapshot().desk?.streakCategoryCounts).toEqual({});
      } finally {
        await mediaOnlyRuntime.stop();
        await fs.rm(mediaOnlyDataDir, { recursive: true, force: true });
      }
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
