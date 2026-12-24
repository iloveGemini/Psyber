import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { saveConfig } from "../src/core/config.ts";
import type { DecisionClient, DecisionRequest, DecisionResponse } from "../src/core/decision.ts";
import { readPrompt } from "../src/core/prompts.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import {
  appendPulseLog,
  evaluatePulseHardGate,
  evaluatePulseWakeGate,
  evaluateSolitudeHardGate,
  evaluateSolitudeWakeGate,
  parseSoloGatePrompt,
  parseWakeGatePrompt,
  readPulseDebugView,
  renderPulseSnapshot,
  type PulseSnapshotInput,
} from "../src/mood/pulse.ts";
import { buildDefaultPulseScenarios, runPulseDryrunSuite } from "../scripts/dryrun_pulse.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

function makeBaseSnapshot(nowMs: number, overrides: Partial<PulseSnapshotInput> = {}): PulseSnapshotInput {
  return {
    nowMs,
    timeZone: "Asia/Shanghai",
    doorState: "open",
    unreadDoorNotesCount: 0,
    inSleepWindow: false,
    inResidentDnd: false,
    userUndisturbed: false,
    cinemaActive: false,
    proactiveEnabled: true,
    wakeBudgetRemaining: 5,
    consecutiveUnansweredWakes: 0,
    lastUserMessageMs: nowMs - 2 * 3_600_000,
    lastInteractionMs: nowMs - 2 * 3_600_000,
    lastWakeMs: null,
    lastPulseEvalMs: null,
    ...overrides,
  };
}

class StubDecisionClient implements DecisionClient {
  calls: DecisionRequest[] = [];
  private readonly handler: (req: DecisionRequest) => Promise<DecisionResponse>;

  constructor(handler: (req: DecisionRequest) => Promise<DecisionResponse>) {
    this.handler = handler;
  }

  async decide(req: DecisionRequest): Promise<DecisionResponse> {
    this.calls.push(req);
    return await this.handler(req);
  }
}

describe("Spec 06 · 周期脉冲唤醒门控与自主触发自留提示", () => {
  test("提示词解析与规范：wake-gate.md 双边判据完整，wake.md / main.md 含自留提示约定", async () => {
    const wakeGate = await readPrompt(PROMPTS_DIR, "wake-gate.md");
    const spec = parseWakeGatePrompt(wakeGate.body);
    expect(spec.instructions).toContain("<pulse_snapshot>");
    expect(spec.instructions).toContain("时间与互动节律");
    expect(spec.trueDescription).toContain("core/state.md");
    expect(spec.trueDescription).toContain("未读门缝纸条");
    expect(spec.trueDescription).toContain("不应视为长期禁令");
    expect(spec.falseDescription).toContain("今日已经为同一件事");
    expect(spec.falseDescription).toContain("[SILENT]");

    const wakePrompt = await readPrompt(PROMPTS_DIR, "wake.md");
    expect(wakePrompt.body).toContain("留给自己的提示");
    expect(wakePrompt.body).toContain("[SILENT]");

    const mainPrompt = await readPrompt(PROMPTS_DIR, "main.md");
    expect(mainPrompt.body).toContain("triggers");
    expect(mainPrompt.body).toContain("原样递回");
  });

  test("第 1 层确定性硬门禁（0 Token）：全部拦阻条件与关门但有未读纸条白名单", () => {
    const nowMs = Date.UTC(2026, 10, 30, 6, 0, 0); // 14:00 Asia/Shanghai
    const base = makeBaseSnapshot(nowMs);

    expect(evaluatePulseHardGate(base, { mode: "off" })).toEqual({
      allowed: false,
      blockReason: "pulse_off",
    });
    expect(evaluatePulseHardGate(base, { mode: "active" })).toEqual({ allowed: true });

    // 关门无纸条拦截；关门但有未读门缝纸条放行；quiet 静思态始终拦截
    expect(evaluatePulseHardGate({ ...base, doorState: "closed", unreadDoorNotesCount: 0 }, { mode: "active" })).toEqual({
      allowed: false,
      blockReason: "door_closed",
    });
    expect(evaluatePulseHardGate({ ...base, doorState: "closed", unreadDoorNotesCount: 2 }, { mode: "active" })).toEqual({
      allowed: true,
    });
    expect(evaluatePulseHardGate({ ...base, doorState: "quiet", unreadDoorNotesCount: 2 }, { mode: "active" })).toEqual({
      allowed: false,
      blockReason: "door_quiet",
    });

    expect(evaluatePulseHardGate({ ...base, inSleepWindow: true }, { mode: "active" })).toEqual({
      allowed: false,
      blockReason: "in_sleep_window",
    });
    expect(evaluatePulseHardGate({ ...base, inResidentDnd: true }, { mode: "active" })).toEqual({
      allowed: false,
      blockReason: "in_resident_dnd",
    });
    expect(evaluatePulseHardGate({ ...base, userUndisturbed: true }, { mode: "active" })).toEqual({
      allowed: false,
      blockReason: "user_undisturbed",
    });
    expect(evaluatePulseHardGate({ ...base, cinemaActive: true }, { mode: "active" })).toEqual({
      allowed: false,
      blockReason: "cinema_active",
    });
    expect(evaluatePulseHardGate({ ...base, proactiveEnabled: false }, { mode: "active" })).toEqual({
      allowed: false,
      blockReason: "proactive_disabled",
    });
    expect(evaluatePulseHardGate({ ...base, wakeBudgetRemaining: 0 }, { mode: "active" })).toEqual({
      allowed: false,
      blockReason: "budget_exhausted",
    });
    expect(evaluatePulseHardGate({ ...base, consecutiveUnansweredWakes: 2 }, { mode: "active" })).toEqual({
      allowed: false,
      blockReason: "unanswered_cap",
    });
    expect(
      evaluatePulseHardGate({ ...base, lastUserMessageMs: nowMs - 10 * 60_000 }, { mode: "active" }),
    ).toEqual({
      allowed: false,
      blockReason: "user_in_active_chat",
    });
    expect(
      evaluatePulseHardGate(
        { ...base, lastWakeMs: nowMs - 60 * 60_000 },
        { mode: "active", minCooldownMin: 120 },
      ),
    ).toEqual({
      allowed: false,
      blockReason: "cooldown",
    });
    expect(
      evaluatePulseHardGate(
        { ...base, lastPulseEvalMs: nowMs - 10 * 60_000 },
        { mode: "active", intervalMin: 30 },
      ),
    ).toEqual({
      allowed: false,
      blockReason: "interval_not_due",
    });
  });

  test("renderPulseSnapshot 产出纯客观 5 维清单、脱敏密钥且最多保留 5 条今日唤醒轨迹", () => {
    const nowMs = Date.UTC(2026, 10, 30, 12, 30, 0); // 20:30 Asia/Shanghai
    const snapshot = renderPulseSnapshot(
      makeBaseSnapshot(nowMs, {
        recent7dActiveDaysInSlot: 5,
        lastProactiveUnanswered: true,
        perceptionLine: "桌面：刚锁屏；天气：雨 14℃",
        userMoodText: "刚下班",
        residentMoodNote: "在看书",
        unreadDoorNotesCount: 1,
        pendingRelationSignals: ["对方拆阅了之前分享的内容"],
        upcomingDates: ["明天：项目里程碑（第 1 周年）"],
        activeStateItems: ["本周在准备技术分享，密钥 sk-1234567890abcdefghij123456 绝不外泄"],
        openItems: ["上次说到周末想去看展"],
        recentConversationTail: ["对方：晚上开完会再聊", "我：好，忙完歇会"],
        todayWakes: Array.from({ length: 7 }, (_, i) => ({
          timeText: `1${i}:00`,
          reasonSummary: `唤醒记录 ${i + 1}`,
          outcome: i % 2 === 0 ? "silent" : "replied",
        })),
      }),
    );

    expect(snapshot).toContain("<pulse_snapshot>");
    expect(snapshot).toContain("过去 7 天此时段（±1h）对方活跃天数：5/7 天");
    expect(snapshot).toContain("上次主动唤醒状态：对方尚未回复");
    expect(snapshot).toContain("桌面：刚锁屏；天气：雨 14℃");
    expect(snapshot).toContain("未读门缝纸条 1 条；对方拆阅了之前分享的内容");
    expect(snapshot).toContain("今明重要日子：明天：项目里程碑（第 1 周年）");
    expect(snapshot).toContain("上次说到周末想去看展");
    expect(snapshot).not.toContain("sk-1234567890abcdefghij123456");
    // 最多保留最近 5 条唤醒轨迹（第 1、2 条被截掉，第 3..7 条保留）
    expect(snapshot).not.toContain("唤醒记录 1");
    expect(snapshot).not.toContain("唤醒记录 2");
    expect(snapshot).toContain("唤醒记录 3");
    expect(snapshot).toContain("唤醒记录 7");
  });

  test("evaluatePulseWakeGate：shadow / active / skip / 未配或超时异常降级", async () => {
    const nowMs = Date.UTC(2026, 10, 30, 6, 0, 0);
    const input = makeBaseSnapshot(nowMs, { activeStateItems: ["下午有个汇报"] });

    // 未配 decisionClient -> fallback
    const noClient = await evaluatePulseWakeGate(
      { promptsDir: PROMPTS_DIR, decisionClient: undefined, pulseConfig: { mode: "active" } },
      input,
    );
    expect(noClient.action).toBe("fallback");
    if (noClient.action === "fallback") {
      expect(noClient.fallbackReason).toBe("decision_unconfigured");
    }

    // shadow 模式高分 -> shadow_pass（不触发 wake）
    const highClient = new StubDecisionClient(async () => ({
      answers: { worth_reaching_out: { noul: 0.82 } },
      backend: "stub",
    }));
    const shadowRes = await evaluatePulseWakeGate(
      { promptsDir: PROMPTS_DIR, decisionClient: highClient, pulseConfig: { mode: "shadow", threshold: 0.65 } },
      input,
    );
    expect(shadowRes.action).toBe("shadow_pass");
    expect(shadowRes.logEntry.outcome).toBe("shadow_pass");

    // active 模式高分 -> wake
    const activeRes = await evaluatePulseWakeGate(
      { promptsDir: PROMPTS_DIR, decisionClient: highClient, pulseConfig: { mode: "active", threshold: 0.65 } },
      input,
    );
    expect(activeRes.action).toBe("wake");
    if (activeRes.action === "wake") {
      expect(activeRes.wakeReason).toContain("周期处境巡检");
    }

    // 低分 -> skip
    const lowClient = new StubDecisionClient(async () => ({
      answers: { worth_reaching_out: { noul: 0.28 } },
      backend: "stub",
    }));
    const skipRes = await evaluatePulseWakeGate(
      { promptsDir: PROMPTS_DIR, decisionClient: lowClient, pulseConfig: { mode: "active", threshold: 0.65 } },
      input,
    );
    expect(skipRes.action).toBe("skip");

    // 超时或报错 -> fallback
    const errClient = new StubDecisionClient(async () => {
      throw new Error("timeout");
    });
    const errRes = await evaluatePulseWakeGate(
      { promptsDir: PROMPTS_DIR, decisionClient: errClient, pulseConfig: { mode: "active", timeoutMs: 500 } },
      input,
    );
    expect(errRes.action).toBe("fallback");
  });

  test("日志读写、settings 校验与 GET /api/v1/pulse 调试接口，及 Runtime shadow/active/fallback 与 trigger 自留提示端到端", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-pulse-e2e-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 10, 30, 5, 0, 0), tz); // 13:00 Asia/Shanghai
    const mockModel = new MockChatModel();
    let nextDecisionScore: number | Error = 0.85;
    const stubDecision = new StubDecisionClient(async () => {
      if (nextDecisionScore instanceof Error) {
        throw nextDecisionScore;
      }
      return {
        answers: { worth_reaching_out: { noul: nextDecisionScore } },
        backend: "stub-decision",
      };
    });

    const runtime = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: mockModel,
      decisionClient: stubDecision,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      desktopSender: async () => {},
    });

    try {
      // 准备鉴权令牌与初始记忆文件
      const rawToken = "psyber-pulse-test-token";
      runtime.config.auth.devices = [
        {
          deviceId: "dev-pulse",
          deviceName: "Test",
          platform: "macos",
          tokenHash: hashBearerToken(rawToken),
          createdAt: clock.now(),
          lastSeenAt: clock.now(),
        },
      ];
      runtime.config.circadian = {
        ...runtime.config.circadian!,
        proactiveEnabled: true,
        proactiveMinGapMin: 240,
        proactiveCooldownMin: 120,
        dailyWakeBudget: 5,
      };
      await saveConfig(dataDir, runtime.config);
      await fs.writeFile(
        path.join(dataDir, "memory", "core", "state.md"),
        "---\ntype: core\n---\n- 下午三点有个重要评审\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(dataDir, "memory", "core", "open.md"),
        "---\ntype: core\n---\n- 晚上记得问一下评审顺不顺利\n",
        "utf8",
      );

      // 写一条 2 小时前的用户消息（使距上次互动 2h：不足旧 4h 保底门槛，但超过 30m 活跃聊天窗口）
      clock.setTime(Date.UTC(2026, 10, 30, 3, 0, 0)); // 11:00
      runtime.events.append({
        sessionId: runtime.engine.getActiveSessionId(),
        role: "user",
        kind: "chat",
        content: "下午有个评审，先去忙了",
      });
      clock.setTime(Date.UTC(2026, 10, 30, 5, 0, 0)); // 13:00

      const authHeader = { Authorization: `Bearer ${rawToken}` };

      // 1) GET /api/v1/settings 默认 pulse.mode === "off"
      const s0 = await runtime.app.request("/api/v1/settings", { headers: authHeader });
      expect(s0.status).toBe(200);
      const s0Json = (await s0.json()) as { pulse: { mode: string; intervalMin: number; threshold: number } };
      expect(s0Json.pulse.mode).toBe("off");
      expect(s0Json.pulse.intervalMin).toBe(30);
      expect(s0Json.pulse.threshold).toBe(0.65);

      // 非法 PATCH 拒绝
      const badPatch = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ pulse: { mode: "turbo" } }),
      });
      expect(badPatch.status).toBe(400);

      // 2) 切换到 shadow 模式：打分记录 shadow_pass，不触发主模型 wake
      const pShadow = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({
          pulse: { mode: "shadow", intervalMin: 30, minCooldownMin: 120, threshold: 0.65 },
        }),
      });
      expect(pShadow.status).toBe(200);

      const queueText = (text: string) =>
        mockModel.queueStream(() => [{ type: "text_delta", delta: text }]);
      const queueToolCall = (id: string, name: string, args: Record<string, unknown>) =>
        mockModel.queueStream(() => [{ type: "tool_call", id, name, args }]);

      nextDecisionScore = 0.88;
      const tickShadow = await runtime.tickHeartbeat();
      expect(tickShadow.action).toBe("idle");
      expect(mockModel.requests.length).toBe(0);
      expect(stubDecision.calls.length).toBe(1);
      expect(stubDecision.calls[0]!.input).toContain("下午三点有个重要评审");

      const pulseDebug1 = await runtime.app.request("/api/v1/pulse?limit=10", { headers: authHeader });
      expect(pulseDebug1.status).toBe(200);
      const debug1Json = (await pulseDebug1.json()) as {
        config: { mode: string };
        recent: Array<{ outcome?: string; gatePassed: boolean }>;
        stats: { shadowPassed: number };
      };
      expect(debug1Json.config.mode).toBe("shadow");
      expect(debug1Json.stats.shadowPassed).toBe(1);
      expect(debug1Json.recent[0]!.outcome).toBe("shadow_pass");

      // 3) 切换到 active 模式，推进 35 分钟 -> 过门槛 -> 主模型输出 [SILENT] -> 不扣额度，记录 outcome=silent
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ pulse: { mode: "active" } }),
      });
      clock.advance(35 * 60_000); // 13:35
      queueText("[SILENT]");
      nextDecisionScore = 0.8;
      const tickSilent = await runtime.tickHeartbeat();
      expect(tickSilent.action).toBe("proactive");
      expect(mockModel.requests.length).toBe(1);

      const settingsAfterSilent = (await (
        await runtime.app.request("/api/v1/settings", { headers: authHeader })
      ).json()) as { residentSchedule: { budget: { used: number } } };
      expect(settingsAfterSilent.residentSchedule.budget.used).toBe(0);

      // 4) 推进 130 分钟（跨过 120m 冷却）-> 过门槛 -> 主模型开口回复 -> 扣额度 1，且本次快照带入了上一条 silent 轨迹
      clock.advance(130 * 60_000); // 15:45
      queueText("评审结束了吗？歇口气吧。");
      nextDecisionScore = 0.91;
      const tickReplied = await runtime.tickHeartbeat();
      expect(tickReplied.action).toBe("proactive");
      expect(mockModel.requests.length).toBe(2);
      expect(stubDecision.calls[stubDecision.calls.length - 1]!.input).toContain("选择沉默");

      const settingsAfterReply = (await (
        await runtime.app.request("/api/v1/settings", { headers: authHeader })
      ).json()) as { residentSchedule: { budget: { used: number } } };
      expect(settingsAfterReply.residentSchedule.budget.used).toBe(1);

      // 5) 推进 5 小时（超 4h 旧保底门槛）但决策低分（0.2）-> active 模式跳过，不走旧 4h 保底唤醒
      clock.advance(5 * 3_600_000); // 20:45
      nextDecisionScore = 0.2;
      const tickSkip = await runtime.tickHeartbeat();
      expect(tickSkip.action).toBe("idle");
      expect(mockModel.requests.length).toBe(2);

      // 6) 再推进 35 分钟，Decision 报错 -> 平滑退回旧 4h 保底唤醒！
      clock.advance(35 * 60_000); // 21:20
      nextDecisionScore = new Error("upstream unavailable");
      queueText("忙到现在还顺吗？");
      const tickFallback = await runtime.tickHeartbeat();
      expect(tickFallback.action).toBe("proactive");
      expect(mockModel.requests.length).toBe(3);

      const debugFinal = await readPulseDebugView(dataDir, runtime.config.pulse, 20);
      expect(debugFinal.stats.shadowPassed).toBe(1);
      expect(debugFinal.stats.silent).toBe(1);
      expect(debugFinal.stats.replied).toBe(1);
      expect(debugFinal.stats.skipped).toBe(1);
      expect(debugFinal.stats.fallbacks).toBe(1);

      // 7) 验证 schedule 工具展示动态可监听事件 + trigger 触发时把“当时留给自己的提示”递交给 Psyber
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({
          pulse: { mode: "off" },
          perception: {
            enabled: true,
            place: { enabled: true },
            desk: { enabled: true, localFallback: false },
          },
        }),
      });

      // 借一次聊天轮让模型通过 tool_call 调用 schedule（先无参查看可选事件，再设带自留提示的 trigger）
      queueToolCall("tc-view", "tool_call", { name: "schedule", arguments: {} });
      queueToolCall("tc-set", "tool_call", {
        name: "schedule",
        arguments: {
          why: "等对方到家时问一句今天评审顺不顺",
          schedule: {
            triggers: [
              {
                id: "home-check",
                on: "place.entered",
                match: { value: "home" },
                once: true,
                note: "因为下午评审完刚往回走，到家叫醒我；醒来顺口问问今天评审顺不顺，不想聊就先陪着。",
              },
            ],
          },
        },
      });
      queueText("好，路上小心。");

      const chatRes = await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "我准备回家了", clientMessageId: "cm-home-1" }),
      });
      expect(chatRes.status).toBe(202);
      await runtime.waitForIdle(5_000);

      // 检查 schedule view 返回包含可监听事件列表
      const setCallMessages = mockModel.requests[mockModel.requests.length - 2]!.messages;
      const viewResultText = setCallMessages
        .filter((m) => m.role === "toolResult")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      expect(viewResultText).toContain("当前可监听的感知事件");
      expect(viewResultText).toContain("place.entered");
      expect(viewResultText).toContain("desk.locked");

      // 推进 45 分钟（跨过 30m 活跃聊天窗）并上报“到家” -> 触发 trigger 唤醒
      clock.advance(45 * 60_000);
      queueText("到家啦，今天评审顺不顺？");
      const reportRes = await runtime.app.request("/api/v1/perception/report", {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ sensor: "place", value: "home" }),
      });
      expect(reportRes.status).toBe(200);
      await runtime.waitForIdle(5_000);

      const triggerWakeCall = mockModel.requests[mockModel.requests.length - 1]!;
      const wakePromptText = triggerWakeCall.messages
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      expect(wakePromptText).toContain("感知条件触发");
      expect(wakePromptText).toContain("当时留给自己的提示：因为下午评审完刚往回走，到家叫醒我");
    } finally {
      await runtime.stop({ waitTimeoutMs: 2_000 });
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("appendPulseLog 禁用时不落盘，启用时正确落盘与读取", async () => {
    const dir = path.join(os.tmpdir(), `psyber-pulse-log-${crypto.randomUUID()}`);
    try {
      await appendPulseLog(
        dir,
        {
          ts: new Date().toISOString(),
          mode: "shadow",
          gatePassed: false,
          snapshotSummary: "ignored",
        },
        false,
      );
      const v0 = await readPulseDebugView(dir);
      expect(v0.stats.total).toBe(0);

      await appendPulseLog(
        dir,
        {
          ts: new Date().toISOString(),
          mode: "active",
          gatePassed: true,
          scores: { worth_reaching_out: 0.77 },
          snapshotSummary: "距上次互动约 2 小时",
          outcome: "replied",
        },
        true,
      );
      const v1 = await readPulseDebugView(dir);
      expect(v1.stats.total).toBe(1);
      expect(v1.stats.replied).toBe(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("审查回归：CRLF 双节解析隔离、emoji 截断零孤立代理项、decision->digest->保底降级链（绝不碰 chat）、[SILENT] 轨迹重启回填与睡眠窗不刷日志", async () => {
    // 1) CRLF 与二期 # worth_solo_action 隔离
    const crlfDoc =
      "# worth_reaching_out\r\n主判据指令\r\n\r\n## true\r\n一期真条件\r\n\r\n## false\r\n一期假条件\r\n\r\n# worth_solo_action\r\n## true\r\n二期独处条件\r\n";
    const parsedCrlf = parseWakeGatePrompt(crlfDoc);
    expect(parsedCrlf.instructions).toBe("主判据指令");
    expect(parsedCrlf.trueDescription).toBe("一期真条件");
    expect(parsedCrlf.falseDescription).toBe("一期假条件");
    expect(parsedCrlf.falseDescription).not.toContain("二期独处条件");

    // 2) 长 emoji 文本截断绝不产生孤立 UTF-16 代理项（lone surrogate）
    const nowMs = Date.UTC(2026, 10, 30, 6, 0, 0);
    const emojiLine = `a${"🚀".repeat(90)}`; // 1 + 180 UTF-16 code units -> slice(0, 119) 恰好落在代理对中间
    const snapEmoji = renderPulseSnapshot(
      makeBaseSnapshot(nowMs, {
        activeStateItems: [emojiLine],
        todayWakes: [
          { timeText: "10:00", reasonSummary: "晨间巡检", outcome: "silent" },
          { timeText: "12:30", reasonSummary: "午间巡检", outcome: "silent" },
        ],
      }),
    );
    // 验证不存在孤立高低代理字符
    const hasLoneSurrogate = (s: string): boolean => {
      for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
          if (next < 0xdc00 || next > 0xdfff) return true;
          i++;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };
    expect(hasLoneSurrogate(snapEmoji)).toBe(false);
    expect(snapEmoji).toContain("今日已触发唤醒轨迹（共 2 次，其中 2 次选择沉默）");

    // 3) decision 报错 -> 自动降级到 digest 轻量模型判断一次
    const dataDir = path.join(os.tmpdir(), `psyber-pulse-reg-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 10, 30, 5, 0, 0), tz); // 13:00
    const mockChat = new MockChatModel();
    const mockDigest = new MockChatModel();
    const failingDecision = new StubDecisionClient(async () => {
      throw new Error("decision region blocked");
    });

    const rt1 = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: mockChat,
      digestModel: mockDigest,
      decisionClient: failingDecision,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      desktopSender: async () => {},
    });

    try {
      rt1.config.pulse = {
        mode: "active",
        intervalMin: 30,
        minCooldownMin: 120,
        threshold: 0.65,
        timeoutMs: 3000,
        logEnabled: true,
      };
      rt1.config.circadian = {
        ...rt1.config.circadian!,
        proactiveEnabled: true,
        sleepStart: "23:30",
        sleepEnd: "07:30",
      };
      await saveConfig(dataDir, rt1.config);

      // 2 小时前真实对话
      clock.setTime(Date.UTC(2026, 10, 30, 3, 0, 0)); // 11:00
      rt1.events.append({
        sessionId: rt1.engine.getActiveSessionId(),
        role: "user",
        kind: "chat",
        content: "下午两点答辩完告诉你结果",
      });
      rt1.events.append({
        sessionId: rt1.engine.getActiveSessionId(),
        role: "assistant",
        kind: "chat",
        content: "好呀，答辩顺利",
      });
      clock.setTime(Date.UTC(2026, 10, 30, 5, 0, 0)); // 13:00

      // decision 报错 -> digest 返回 0.85 -> 触发唤醒且本次主模型选择 [SILENT]
      mockDigest.queueStream(() => [
        { type: "text_delta", delta: '{"answers":{"worth_reaching_out":{"noul":0.85}}}' },
      ]);
      mockChat.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);

      const r1 = await rt1.tickHeartbeat();
      expect(r1.action).toBe("proactive");
      expect(failingDecision.calls.length).toBe(1);
      expect(mockDigest.requests.length).toBe(1);
      expect(mockChat.requests.length).toBe(1);

      const debugAfterDigest = await readPulseDebugView(dataDir, rt1.config.pulse, 10);
      expect(debugAfterDigest.recent[0]!.backend).toBe("digest-fallback");
      expect(debugAfterDigest.recent[0]!.outcome).toBe("silent");

      // 4) 进入睡眠窗（01:00）连续心跳 3 次 -> 硬门禁直接拦下，绝不刷爆 pulse.jsonl
      clock.setTime(Date.UTC(2026, 10, 30, 17, 0, 0)); // 次日 01:00
      await rt1.tickHeartbeat();
      clock.advance(15 * 60_000);
      await rt1.tickHeartbeat();
      clock.advance(15 * 60_000);
      await rt1.tickHeartbeat();
      const debugAfterSleep = await readPulseDebugView(dataDir, rt1.config.pulse, 10);
      expect(debugAfterSleep.stats.total).toBe(1);
      expect(debugAfterSleep.stats.blocked).toBe(0);
    } finally {
      await rt1.stop({ waitTimeoutMs: 2_000 });
    }

    // 5) 重启同数据目录（回到当天 15:30，跨越 120m 冷却）：
    //    - 应从 events 自动回填当日 [SILENT] 唤醒轨迹；
    //    - 最近对话收尾摘录应过滤掉 [SILENT]，保留真实对话并使用「助手：」前缀；
    //    - 未配 decision 且未配 digest（仅配 chat）时直接走 decision_unconfigured，绝不调用 chat 打分！
    const clock2 = new VirtualClock(Date.UTC(2026, 10, 30, 7, 30, 0), tz); // 15:30 同日
    const captureDecision = new StubDecisionClient(async () => ({
      answers: { worth_reaching_out: { noul: 0.2 } },
      backend: "stub",
    }));
    const rt2 = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock: clock2,
      chatModel: new MockChatModel(),
      decisionClient: captureDecision,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      desktopSender: async () => {},
    });
    try {
      const r2 = await rt2.tickHeartbeat();
      expect(r2.action).toBe("idle");
      expect(captureDecision.calls.length).toBe(1);
      const snapAfterReboot = captureDecision.calls[0]!.input;
      // 重启后仍带出当日沉默唤醒轨迹与沉默计数
      expect(snapAfterReboot).toContain("今日已触发唤醒轨迹（共 1 次，其中 1 次选择沉默）");
      expect(snapAfterReboot).toContain("结果：选择沉默");
      // 对话尾声摘录过滤掉 [SILENT]，保留真实对话并使用「助手：」前缀
      expect(snapAfterReboot).toContain("对方：下午两点答辩完告诉你结果");
      expect(snapAfterReboot).toContain("助手：好呀，答辩顺利");
      expect(snapAfterReboot).not.toContain("[SILENT]");
    } finally {
      await rt2.stop({ waitTimeoutMs: 2_000 });
    }

    // 6) 未配 decision 与 digest、只配 chat 槽位 -> 直接走 decision_unconfigured，绝不调 chat 打分
    const clock3 = new VirtualClock(Date.UTC(2026, 10, 30, 8, 30, 0), tz); // 16:30（距 11:00 已 5.5h）
    const mockChatNoDecision = new MockChatModel();
    const rt3 = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock: clock3,
      chatModel: mockChatNoDecision,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      desktopSender: async () => {},
    });
    try {
      // 模拟生产配置：只有 chat 槽位，没有 decision 也没有 digest
      rt3.config.llm = {
        providers: { p1: { kind: "openai-compat", authMode: "api_key", baseUrl: "http://127.0.0.1:9" } },
        slots: { chat: { provider: "p1", model: "expensive-chat" } },
        thinking: { enabled: false, level: "off" },
      };
      // 预期走 decision_unconfigured -> 退回旧 4h 保底心跳 -> 只调用一次主模型生成问候（不是分类打分）
      mockChatNoDecision.queueStream(() => [{ type: "text_delta", delta: "答辩结束了吗？" }]);
      const r3 = await rt3.tickHeartbeat();
      expect(r3.action).toBe("proactive");
      expect(mockChatNoDecision.requests.length).toBe(1);
      const debugNoDecision = await readPulseDebugView(dataDir, rt3.config.pulse, 10);
      expect(debugNoDecision.recent[0]!.fallback).toBe("decision_unconfigured");
    } finally {
      await rt3.stop({ waitTimeoutMs: 2_000 });
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("pulse:dryrun 干跑脚本离线验证：15 场景基线 vs 带记忆对照零副作用执行", async () => {
    const scenarios = buildDefaultPulseScenarios();
    expect(scenarios.length).toBe(15);

    const stub = new StubDecisionClient(async (req) => ({
      answers: {
        worth_reaching_out: {
          noul: req.input.includes("未读门缝纸条") || req.input.includes("重要评审") ? 0.85 : 0.35,
        },
      },
      backend: "stub-dryrun",
    }));

    const baseline = await runPulseDryrunSuite({
      promptsDir: PROMPTS_DIR,
      timeZone: "Asia/Shanghai",
      threshold: 0.65,
      timeoutMs: 3000,
      decisionClient: stub,
      overlay: null,
      scenarios,
    });
    expect(baseline.length).toBe(15);
    expect(baseline.filter((r) => r.result.action === "blocked").length).toBe(3);
    expect(stub.calls.length).toBe(12);

    const withMemory = await runPulseDryrunSuite({
      promptsDir: PROMPTS_DIR,
      timeZone: "Asia/Shanghai",
      threshold: 0.65,
      timeoutMs: 3000,
      decisionClient: stub,
      overlay: {
        activeStateItems: ["本周在准备重要评审"],
        openItems: ["记得问问周末看展计划"],
        upcomingDates: [],
        recentConversationTail: ["对方：今晚早点休息", "助手：嗯，晚安"],
        residentMoodNote: "在整理书桌",
      },
      scenarios,
    });
    expect(withMemory.length).toBe(15);
    const d1Afternoon = withMemory.find((r) => r.id === "D1-06")!;
    expect(d1Afternoon.snapshotText).toContain("本周在准备重要评审");
    expect(d1Afternoon.snapshotText).toContain("记得问问周末看展计划");
    expect(d1Afternoon.snapshotText).toContain("在整理书桌");
  });

  test("Slice 1：独处轨 # worth_solo_action 双轨脉冲门控与 schedule.addAlarm 增量独处自约闹钟", async () => {
    // 1) wake-gate.md 的 # worth_solo_action 解析与 wake.md 独处指引
    const wakeGate = await readPrompt(PROMPTS_DIR, "wake-gate.md");
    const soloSpec = parseSoloGatePrompt(wakeGate.body);
    expect(soloSpec.trueDescription).toContain("独处");
    expect(soloSpec.falseDescription).toContain("独处");
    const wakePrompt = await readPrompt(PROMPTS_DIR, "wake.md");
    expect(wakePrompt.body).toContain("属于你自己的空档");
    expect(wakePrompt.body).toContain("addAlarm");

    // 2) evaluateSolitudeHardGate：默认关闭拦截；开启后仅拦睡眠窗/自设勿扰/观影/热聊/独立额度/独立冷却
    const nowMs = Date.UTC(2026, 10, 30, 6, 0, 0);
    const soloBase = {
      nowMs,
      inSleepWindow: false,
      inResidentDnd: false,
      cinemaActive: false,
      proactiveEnabled: true,
      solitudeBudgetRemaining: 3,
      lastUserMessageMs: nowMs - 2 * 3_600_000,
      lastSolitudeMs: null,
      lastSolitudeEvalMs: null,
    };
    expect(evaluateSolitudeHardGate(soloBase, { mode: "active" })).toEqual({
      allowed: false,
      blockReason: "solitude_disabled",
    });
    const soloOn = {
      mode: "active" as const,
      intervalMin: 30,
      solitude: { enabled: true, dailyBudget: 3, minCooldownMin: 180, threshold: 0.6 },
    };
    expect(evaluateSolitudeHardGate(soloBase, soloOn)).toEqual({ allowed: true });
    expect(evaluateSolitudeHardGate({ ...soloBase, inSleepWindow: true }, soloOn)).toEqual({
      allowed: false,
      blockReason: "in_sleep_window",
    });
    expect(evaluateSolitudeHardGate({ ...soloBase, inResidentDnd: true }, soloOn)).toEqual({
      allowed: false,
      blockReason: "in_resident_dnd",
    });
    expect(evaluateSolitudeHardGate({ ...soloBase, cinemaActive: true }, soloOn)).toEqual({
      allowed: false,
      blockReason: "cinema_active",
    });
    expect(evaluateSolitudeHardGate({ ...soloBase, solitudeBudgetRemaining: 0 }, soloOn)).toEqual({
      allowed: false,
      blockReason: "solitude_budget_exhausted",
    });
    expect(
      evaluateSolitudeHardGate({ ...soloBase, lastUserMessageMs: nowMs - 10 * 60_000 }, soloOn),
    ).toEqual({
      allowed: false,
      blockReason: "user_in_active_chat",
    });
    expect(
      evaluateSolitudeHardGate({ ...soloBase, lastSolitudeMs: nowMs - 60 * 60_000 }, soloOn),
    ).toEqual({
      allowed: false,
      blockReason: "solitude_cooldown",
    });
    expect(
      evaluateSolitudeHardGate({ ...soloBase, lastSolitudeEvalMs: nowMs - 10 * 60_000 }, soloOn),
    ).toEqual({
      allowed: false,
      blockReason: "interval_not_due",
    });

    // 3) evaluateSolitudeWakeGate 单元测试
    const soloClient = new StubDecisionClient(async (req) => ({
      answers: { worth_solo_action: { noul: req.questions.worth_solo_action ? 0.81 : 0.1 } },
      backend: "stub-solo",
    }));
    const soloEval = await evaluateSolitudeWakeGate(
      { promptsDir: PROMPTS_DIR, decisionClient: soloClient, pulseConfig: soloOn },
      {
        ...makeBaseSnapshot(nowMs, { userUndisturbed: true }),
        solitudeBudgetRemaining: 3,
        lastSolitudeMs: null,
        lastSolitudeEvalMs: null,
      },
    );
    expect(soloEval.action).toBe("wake");
    expect(soloEval.logEntry.track).toBe("solitude");
    expect(soloClient.calls[0]!.input).toContain("对方当前状态：已开启勿扰（想独处）");
    expect(soloClient.calls[0]!.input).toContain("今日剩余独处额度：3 次");

    // 4) Runtime 端到端：用户勿扰时联系轨被挡 -> 独处轨接管触发 [SILENT]，扣独处额度/冷却但不扣聊天唤醒额度；
    //    再验证 schedule.addAlarm 增量追加独处闹钟不覆盖既有 daily/dnd，并在用户勿扰下准点触发
    const dataDir = path.join(os.tmpdir(), `psyber-slice1-e2e-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 10, 30, 5, 0, 0), tz); // 13:00
    const mockModel = new MockChatModel();
    let reachOutScore = 0.2;
    let soloScore = 0.85;
    const stubDecision = new StubDecisionClient(async (req): Promise<DecisionResponse> => {
      if (req.questions.worth_solo_action) {
        return { answers: { worth_solo_action: { noul: soloScore } }, backend: "stub-solo" };
      }
      return { answers: { worth_reaching_out: { noul: reachOutScore } }, backend: "stub-reach" };
    });

    const runtime = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: mockModel,
      decisionClient: stubDecision,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      desktopSender: async () => {},
    });

    try {
      const rawToken = "psyber-slice1-token";
      runtime.config.auth.devices = [
        {
          deviceId: "dev-s1",
          deviceName: "Test",
          platform: "macos",
          tokenHash: hashBearerToken(rawToken),
          createdAt: clock.now(),
          lastSeenAt: clock.now(),
        },
      ];
      runtime.config.circadian = {
        ...runtime.config.circadian!,
        proactiveEnabled: true,
        dailyWakeBudget: 5,
      };
      await saveConfig(dataDir, runtime.config);
      const authHeader = { Authorization: `Bearer ${rawToken}`, "Content-Type": "application/json" };

      // 通过 PATCH /api/v1/settings 校验并开启 pulse.solitude
      const badSolPatch = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeader,
        body: JSON.stringify({ pulse: { solitude: { dailyBudget: 99 } } }),
      });
      expect(badSolPatch.status).toBe(400);

      const okSolPatch = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeader,
        body: JSON.stringify({
          pulse: {
            mode: "active",
            intervalMin: 30,
            minCooldownMin: 120,
            threshold: 0.65,
            solitude: { enabled: true, dailyBudget: 3, minCooldownMin: 180, threshold: 0.6 },
          },
        }),
      });
      expect(okSolPatch.status).toBe(200);

      // 写一条 2 小时前的聊天记录，然后开启用户勿扰
      clock.setTime(Date.UTC(2026, 10, 30, 3, 0, 0)); // 11:00
      runtime.events.append({
        sessionId: runtime.engine.getActiveSessionId(),
        role: "user",
        kind: "chat",
        content: "我去开个长会，先开勿扰",
      });
      clock.setTime(Date.UTC(2026, 10, 30, 5, 0, 0)); // 13:00
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers: authHeader,
        body: JSON.stringify({ undisturbed: true }),
      });

      // 用户勿扰下联系轨被硬拦 -> 独处轨接管 -> 模型在独处轮里调用 addAlarm 设 25 分钟后的独处自约闹钟并 [SILENT] 结束
      mockModel.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-solo-setup-daily",
          name: "tool_call",
          args: {
            name: "schedule",
            arguments: {
              why: "先记一个日常巡检与午休勿扰",
              schedule: {
                daily: [{ id: "morning", at: "09:00", note: "早安" }],
                dnd: [{ when: { time: { from: "12:00", to: "12:30" } }, note: "午休" }],
              },
            },
          },
        },
      ]);
      mockModel.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-solo-add-alarm",
          name: "tool_call",
          args: {
            name: "schedule",
            arguments: {
              why: "25 分钟后回来接着整理笔记",
              addAlarm: {
                inMinutes: 25,
                note: "继续读刚才那本书的下一章",
                mode: "solitude",
              },
            },
          },
        },
      ]);
      mockModel.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);

      const soloTick = await runtime.tickHeartbeat();
      expect(soloTick.action).toBe("proactive");
      if (soloTick.action === "proactive") {
        expect(soloTick.reason).toContain("独处自处轮");
      }

      // 独处轮 [SILENT] 不扣聊天唤醒额度，且 pulse.jsonl 记录 track: "solitude" 与 outcome: "silent"
      const sAfterSolo = (await (
        await runtime.app.request("/api/v1/settings", { headers: authHeader })
      ).json()) as {
        residentSchedule: {
          budget: { used: number };
          schedule: {
            daily: Array<{ id: string }>;
            dnd: Array<{ note?: string }>;
            alarms: Array<{ note?: string; mode?: string }>;
          };
        };
      };
      expect(sAfterSolo.residentSchedule.budget.used).toBe(0);
      // addAlarm 增量添加保留了原有 daily 与 dnd
      expect(sAfterSolo.residentSchedule.schedule.daily.length).toBe(1);
      expect(sAfterSolo.residentSchedule.schedule.dnd.length).toBe(1);
      expect(sAfterSolo.residentSchedule.schedule.alarms.length).toBe(1);
      expect(sAfterSolo.residentSchedule.schedule.alarms[0]!.mode).toBe("solitude");

      const debugSolo = await readPulseDebugView(dataDir, runtime.config.pulse, 10);
      expect(debugSolo.recent[0]!.track).toBe("solitude");
      expect(debugSolo.recent[0]!.outcome).toBe("silent");

      // 推进 26 分钟（仍在独处冷却 180m 内，且用户仍处于勿扰状态）-> 独处自约闹钟应准点触发！
      clock.advance(26 * 60_000); // 13:26
      mockModel.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);
      const alarmTick = await runtime.tickHeartbeat();
      expect(alarmTick.action).toBe("alarm");
      if (alarmTick.action === "alarm") {
        expect(alarmTick.reason).toContain("独处自约闹钟");
        expect(alarmTick.reason).toContain("继续读刚才那本书的下一章");
      }
      // 独处自约闹钟 [SILENT] 也不扣聊天唤醒额度
      const sAfterAlarm = (await (
        await runtime.app.request("/api/v1/settings", { headers: authHeader })
      ).json()) as { residentSchedule: { budget: { used: number } } };
      expect(sAfterAlarm.residentSchedule.budget.used).toBe(0);

      // 关闭勿扰后仅推进 35 分钟（仍在 120m 主动联系冷却窗内、180m 独处冷却窗内）：
      // 前序静默独处轮与静默独处闹钟不应污染 lastWakeMs，因此联系轨仍应被正常评估（低分跳过）
      await runtime.app.request("/api/v1/user-status", {
        method: "PATCH",
        headers: authHeader,
        body: JSON.stringify({ undisturbed: false }),
      });
      clock.advance(35 * 60_000); // 14:01
      reachOutScore = 0.15;
      const reachEvalAfterSilentSolo = await runtime.tickHeartbeat();
      expect(reachEvalAfterSilentSolo.action).toBe("idle");
      expect(stubDecision.calls.some((c) => Boolean(c.questions.worth_reaching_out))).toBe(true);

      // 再推进 155 分钟（距 13:26 跨过 180m 独处冷却），联系轨低分跳过 -> 独处轨再次补位触发
      clock.advance(155 * 60_000); // 16:36
      reachOutScore = 0.15;
      soloScore = 0.82;
      mockModel.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);
      const secondSolo = await runtime.tickHeartbeat();
      expect(secondSolo.action).toBe("proactive");
      if (secondSolo.action === "proactive") {
        expect(secondSolo.reason).toContain("独处自处轮");
      }
    } finally {
      await runtime.stop({ waitTimeoutMs: 2_000 });
    }

    // 5) 重启同数据目录（距上次独处仅 60 分钟，且当日独处额度仍有剩余）：
    //    应从 SQLite events 回填 lastSolitudeMs，继续维持 180m 独处冷却，不会重启后立刻重触
    const clockReboot = new VirtualClock(clock.now() + 60 * 60_000, tz); // 17:36
    const rebootDecision = new StubDecisionClient(async (req): Promise<DecisionResponse> => {
      if (req.questions.worth_solo_action) {
        return { answers: { worth_solo_action: { noul: 0.9 } }, backend: "stub-solo" };
      }
      return { answers: { worth_reaching_out: { noul: 0.1 } }, backend: "stub-reach" };
    });
    const runtimeReboot = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock: clockReboot,
      chatModel: new MockChatModel(),
      decisionClient: rebootDecision,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      desktopSender: async () => {},
    });
    try {
      const rebootTick = await runtimeReboot.tickHeartbeat();
      expect(rebootTick.action).toBe("idle");
      // 联系轨评估了一次（低分跳过），独处轨因重启回填的 lastSolitudeMs 冷却未到期被硬拦，不调分类器
      expect(rebootDecision.calls.some((c) => Boolean(c.questions.worth_reaching_out))).toBe(true);
      expect(rebootDecision.calls.some((c) => Boolean(c.questions.worth_solo_action))).toBe(false);
    } finally {
      await runtimeReboot.stop({ waitTimeoutMs: 2_000 });
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：独处轨零点静默护栏（00:00–06:59）与跨轨 60 分钟防二连醒冷却", async () => {
    const tz = "Asia/Shanghai";
    const soloCfg = {
      mode: "active" as const,
      intervalMin: 30,
      minCooldownMin: 120,
      solitude: { enabled: true, dailyBudget: 3, minCooldownMin: 180, threshold: 0.6 },
    };
    const at0004 = Date.UTC(2026, 11, 18, 16, 4, 0); // 2026-12-19 00:04 CST
    const at0804 = Date.UTC(2026, 11, 19, 0, 4, 0); // 2026-12-19 08:04 CST
    const base = {
      inSleepWindow: false,
      inResidentDnd: false,
      doorState: "open" as const,
      cinemaActive: false,
      proactiveEnabled: true,
      solitudeBudgetRemaining: 3,
      lastUserMessageMs: null,
      lastSolitudeMs: null,
      lastSolitudeEvalMs: null,
      timeZone: tz,
    };

    // 1) 00:04 本地时间被 late_night_quiet 硬拦，绝不提前烧掉当天独处预算
    expect(evaluateSolitudeHardGate({ ...base, nowMs: at0004 }, soloCfg)).toEqual({
      allowed: false,
      blockReason: "late_night_quiet",
    });

    // 2) 08:04 若 30 分钟前刚发生过主轨/触发器唤醒，被 recent_wake_cooldown 拦截（防 07:34 -> 08:04 二连醒）
    expect(
      evaluateSolitudeHardGate({ ...base, nowMs: at0804, lastWakeMs: at0804 - 30 * 60_000 }, soloCfg),
    ).toEqual({
      allowed: false,
      blockReason: "recent_wake_cooldown",
    });

    // 3) 距离上次非独处唤醒满 60 分钟后放行
    expect(
      evaluateSolitudeHardGate({ ...base, nowMs: at0804, lastWakeMs: at0804 - 61 * 60_000 }, soloCfg),
    ).toEqual({ allowed: true });

    // 4) wake-gate.md 已明确写入深夜与锁屏未起床压分判据
    const loaded = await readPrompt(PROMPTS_DIR, "wake-gate.md");
    const spec = parseWakeGatePrompt(loaded.body);
    expect(spec.falseDescription).toContain("00:00–07:30");
    expect(spec.falseDescription).toContain("锁屏");
  });
});
