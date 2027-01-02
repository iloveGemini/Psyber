import fs from "node:fs/promises";
import path from "node:path";
import { localDateTime, weekdayOfDay, localDay } from "../core/clock.ts";
import {
  mergePulseConfig,
  type DoorState,
  type PulseConfig,
  type PulseMode,
} from "../core/config.ts";
import {
  sanitizeUnicode,
  type DecisionClient,
  type DecisionQuestion,
} from "../core/decision.ts";
import { readPrompt } from "../core/prompts.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "../core/logger.ts";
import { redactSecrets } from "../core/redact.ts";

const PULSE_ACTIVE_CHAT_WINDOW_MS = 30 * 60_000;
/** 任意非独处唤醒结束后，独处轨至少避让 60 分钟，避免主轨/触发器与独处轨短时间二连醒 */
const PULSE_SOLITUDE_CROSS_TRACK_COOLDOWN_MS = 60 * 60_000;
/** 零点至清晨 07:00（本地时刻）不主动消耗当天独处预算，避免 00:04 就提前烧光白天额度 */
const PULSE_SOLITUDE_LATE_NIGHT_END_HOUR = 7;
const PULSE_LOG_MAX_BYTES = 2 * 1024 * 1024;
const PULSE_LOG_REL = path.join("logs", "pulse.jsonl");

export interface PulseTodayWakeTrace {
  /** 本地时刻 HH:mm */
  timeText: string;
  /** 触发原因简述（纯客观） */
  reasonSummary: string;
  /** 唤醒最终动作 */
  outcome: "replied" | "silent" | "error";
}

export interface PulseHardGateInput {
  nowMs: number;
  doorState: DoorState;
  unreadDoorNotesCount: number;
  inSleepWindow: boolean;
  inResidentDnd: boolean;
  userUndisturbed: boolean;
  cinemaActive: boolean;
  proactiveEnabled: boolean;
  wakeBudgetRemaining: number;
  consecutiveUnansweredWakes: number;
  lastUserMessageMs: number | null;
  lastWakeMs: number | null;
  lastPulseEvalMs: number | null;
}

export interface PulseSnapshotInput extends PulseHardGateInput {
  timeZone: string;
  /** 上次任意有效互动时间（用于展示距上次互动时长，未传回落 lastUserMessageMs） */
  lastInteractionMs?: number | null;
  /** 复用 PerceptionHub.renderContextLine() 产出的单行余光摘要 */
  perceptionLine?: string | null;
  /** 过去 7 天内，与当前本地时刻 ±1h 同窗口里用户活跃过的天数（0..7） */
  recent7dActiveDaysInSlot?: number | null;
  /** 上一次主动唤醒（发前 30m 无对方消息）至今是否仍超时未回 */
  lastProactiveUnanswered?: boolean;
  /** 今日已触发唤醒记录（最多最近 5 条，防同一事项每 30m 重复放行） */
  todayWakes?: PulseTodayWakeTrace[];
  /** core/state.md 过滤过期后的有效条目 */
  activeStateItems?: string[];
  /** core/open.md 未完挂念与想做的事 */
  openItems?: string[];
  /** core/dates.md 今明两天重要日子 */
  upcomingDates?: string[];
  /** 用户状态签 */
  userMoodText?: string | null;
  /** 未消费关系事件（如门缝纸条、拆阅回执、抽屉被翻提示） */
  pendingRelationSignals?: string[];
  /** 最近 1~2 轮对话尾声极简摘录（2~4 句，每句 <= 120 字） */
  recentConversationTail?: string[];
  /** Psyber 当前个签或门牌便签 */
  residentMoodNote?: string | null;
  /** 可选：独处轨当日剩余额度（仅独处门控快照注入） */
  solitudeBudgetRemaining?: number;
  /** 可选：上次独处唤醒完成时间（仅独处门控快照注入） */
  lastSolitudeMs?: number | null;
}

export interface PulseSolitudeHardGateInput {
  nowMs: number;
  inSleepWindow: boolean;
  doorState?: DoorState;
  inResidentDnd: boolean;
  cinemaActive: boolean;
  proactiveEnabled: boolean;
  solitudeBudgetRemaining: number;
  lastUserMessageMs: number | null;
  lastSolitudeMs: number | null;
  lastSolitudeEvalMs: number | null;
  /** 可选：最近一次主轨/触发器唤醒时间，用于跨轨短冷却防二连醒 */
  lastWakeMs?: number | null;
  /** 可选：本地时区，用于拦截 00:00–06:59 深夜提前消耗当天独处预算 */
  timeZone?: string;
}

export interface PulseLogEntry {
  ts: string;
  mode: PulseMode;
  track?: "reach_out" | "solitude";
  gatePassed: boolean;
  blockReason?: string;
  fallback?: string;
  backend?: string;
  scores?: Record<string, number>;
  snapshotSummary: string;
  wakeReason?: string;
  outcome?: "replied" | "silent" | "error" | "shadow_pass";
}

export type PulseEvaluationResult =
  | { action: "blocked"; blockReason: string; logEntry: PulseLogEntry }
  | { action: "fallback"; fallbackReason: string; logEntry: PulseLogEntry }
  | { action: "skip"; score: number; logEntry: PulseLogEntry }
  | { action: "shadow_pass"; score: number; wakeReason: string; logEntry: PulseLogEntry }
  | { action: "wake"; score: number; wakeReason: string; logEntry: PulseLogEntry };

export interface PulseDebugView {
  config: PulseConfig;
  recent: PulseLogEntry[];
  stats: {
    total: number;
    passed: number;
    blocked: number;
    skipped: number;
    shadowPassed: number;
    replied: number;
    silent: number;
    errors: number;
    fallbacks: number;
  };
}

export interface WakeGateQuestionSpec {
  instructions: string;
  trueDescription: string;
  falseDescription: string;
}

const DEFAULT_WAKE_GATE_SPEC: WakeGateQuestionSpec = {
  instructions:
    "根据 `<pulse_snapshot>` 中的客观处境清单，判断此刻是否值得唤醒主模型自主决定要不要主动联系对方或推进相关事务。",
  trueDescription:
    "存在清晰、自然且今日尚未重复处理过的时机或缘由（如记挂事项刚过关键时间点、对方刚从忙碌歇下来或到家、今明有重要日子、有未读门缝纸条或关系事件、或平时此时段常聊但已久未互动且当下空闲）。",
  falseDescription:
    "对方正处于深度专注/开会/驾驶/睡眠/显疲惫勿扰，或处于深夜/刚出免打扰且桌面锁屏尚未起床，或今日已为同一件事唤醒过（含已选择沉默），或刚聊完不久，或属于无事找事式的机械打卡寒暄。",
};

const DEFAULT_SOLO_GATE_SPEC: WakeGateQuestionSpec = {
  instructions:
    "根据 `<pulse_snapshot>` 中的客观处境清单，判断此刻是否适合唤醒主模型进入一次安静的独处时间（不去打扰对方，自己看书、记笔记、查资料、整理抽屉或更新状态）。",
  trueDescription:
    "对方正在忙/开会/勿扰/关门或存在安静空档，且手头有自己想推进的事、没读完的书或近期挂念，适合安静独处。",
  falseDescription:
    "刚刚还在和对方高频对话，或刚结束一次独处不久、处于深夜睡眠窗或今日已多次独处。",
};

function parseGateSection(
  body: string,
  sectionName: string,
  fallback: WakeGateQuestionSpec,
): WakeGateQuestionSpec {
  const startMatch = new RegExp(`^#\\s+${sectionName}[ \\t]*\\r?$`, "im").exec(body);
  let section: string;
  if (startMatch) {
    const afterHeading = body.slice(startMatch.index + startMatch[0].length);
    const nextH1 = /\r?\n#\s+\S/.exec(afterHeading);
    section = (nextH1 ? afterHeading.slice(0, nextH1.index) : afterHeading).trim();
  } else if (sectionName === "worth_reaching_out") {
    section = body.trim();
  } else {
    return fallback;
  }
  if (!section) return fallback;

  const subRe = /^##\s+(true|false)[ \t]*\r?$/gim;
  const matches: Array<{ key: "true" | "false"; start: number; contentStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = subRe.exec(section)) !== null) {
    matches.push({
      key: m[1]!.toLowerCase() as "true" | "false",
      start: m.index,
      contentStart: m.index + m[0].length,
    });
  }
  if (matches.length === 0) {
    return {
      ...fallback,
      instructions: section || fallback.instructions,
    };
  }

  const instructions = section.slice(0, matches[0]!.start).trim() || fallback.instructions;
  let trueDescription = fallback.trueDescription;
  let falseDescription = fallback.falseDescription;
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.start : section.length;
    const text = section.slice(cur.contentStart, nextStart).trim();
    if (!text) continue;
    if (cur.key === "true") trueDescription = text;
    else falseDescription = text;
  }
  return { instructions, trueDescription, falseDescription };
}

/** 解析 `prompts/wake-gate.md` 的 `# worth_reaching_out` 与 `## true` / `## false` 双边判据 */
export function parseWakeGatePrompt(body: string): WakeGateQuestionSpec {
  return parseGateSection(body, "worth_reaching_out", DEFAULT_WAKE_GATE_SPEC);
}

/** 解析 `prompts/wake-gate.md` 的 `# worth_solo_action` 与 `## true` / `## false` 双边判据 */
export function parseSoloGatePrompt(body: string): WakeGateQuestionSpec {
  return parseGateSection(body, "worth_solo_action", DEFAULT_SOLO_GATE_SPEC);
}

/** 独处轨第 1 层确定性硬门禁（0 Token）：允许对方勿扰或关门时安静独处，仅拦睡眠窗、自设勿扰、观影、热聊与额度/冷却 */
export function evaluateSolitudeHardGate(
  input: PulseSolitudeHardGateInput,
  cfgInput?: Partial<PulseConfig>,
): { allowed: true } | { allowed: false; blockReason: string } {
  const cfg = mergePulseConfig(cfgInput);
  if (cfg.mode === "off") {
    return { allowed: false, blockReason: "pulse_off" };
  }
  if (input.doorState === "departed") {
    return { allowed: false, blockReason: "door_departed" };
  }
  const sol = cfg.solitude;
  if (!sol?.enabled) {
    return { allowed: false, blockReason: "solitude_disabled" };
  }
  if (input.inSleepWindow) {
    return { allowed: false, blockReason: "in_sleep_window" };
  }
  if (input.inResidentDnd) {
    return { allowed: false, blockReason: "in_resident_dnd" };
  }
  if (input.timeZone) {
    const localHour = Number(localDateTime(input.nowMs, input.timeZone).slice(11, 13));
    if (Number.isFinite(localHour) && localHour >= 0 && localHour < PULSE_SOLITUDE_LATE_NIGHT_END_HOUR) {
      return { allowed: false, blockReason: "late_night_quiet" };
    }
  }
  if (input.cinemaActive) {
    return { allowed: false, blockReason: "cinema_active" };
  }
  if (!input.proactiveEnabled) {
    return { allowed: false, blockReason: "proactive_disabled" };
  }
  if (input.solitudeBudgetRemaining <= 0) {
    return { allowed: false, blockReason: "solitude_budget_exhausted" };
  }
  if (
    input.lastUserMessageMs !== null &&
    input.nowMs - input.lastUserMessageMs < PULSE_ACTIVE_CHAT_WINDOW_MS
  ) {
    return { allowed: false, blockReason: "user_in_active_chat" };
  }
  if (
    input.lastWakeMs !== undefined &&
    input.lastWakeMs !== null &&
    input.nowMs - input.lastWakeMs < PULSE_SOLITUDE_CROSS_TRACK_COOLDOWN_MS
  ) {
    return { allowed: false, blockReason: "recent_wake_cooldown" };
  }
  if (
    input.lastSolitudeMs !== null &&
    input.nowMs - input.lastSolitudeMs < sol.minCooldownMin * 60_000
  ) {
    return { allowed: false, blockReason: "solitude_cooldown" };
  }
  if (
    input.lastSolitudeEvalMs !== null &&
    input.nowMs - input.lastSolitudeEvalMs < cfg.intervalMin * 60_000
  ) {
    return { allowed: false, blockReason: "interval_not_due" };
  }
  return { allowed: true };
}

/** 第 1 层确定性硬门禁（0 Token）：拦住所有“肯定不该动”的时刻 */
export function evaluatePulseHardGate(
  input: PulseHardGateInput,
  cfgInput?: Partial<PulseConfig>,
): { allowed: true } | { allowed: false; blockReason: string } {
  const cfg = mergePulseConfig(cfgInput);
  if (cfg.mode === "off") {
    return { allowed: false, blockReason: "pulse_off" };
  }
  const allowClosedForDoorNotes =
    input.doorState === "closed" && input.unreadDoorNotesCount > 0;
  if (input.doorState !== "open" && !allowClosedForDoorNotes) {
    return { allowed: false, blockReason: `door_${input.doorState}` };
  }
  if (input.inSleepWindow) {
    return { allowed: false, blockReason: "in_sleep_window" };
  }
  if (input.inResidentDnd) {
    return { allowed: false, blockReason: "in_resident_dnd" };
  }
  if (input.userUndisturbed) {
    return { allowed: false, blockReason: "user_undisturbed" };
  }
  if (input.cinemaActive) {
    return { allowed: false, blockReason: "cinema_active" };
  }
  if (!input.proactiveEnabled) {
    return { allowed: false, blockReason: "proactive_disabled" };
  }
  if (input.wakeBudgetRemaining <= 0) {
    return { allowed: false, blockReason: "budget_exhausted" };
  }
  if (input.consecutiveUnansweredWakes >= 2) {
    return { allowed: false, blockReason: "unanswered_cap" };
  }
  if (
    input.lastUserMessageMs !== null &&
    input.nowMs - input.lastUserMessageMs < PULSE_ACTIVE_CHAT_WINDOW_MS
  ) {
    return { allowed: false, blockReason: "user_in_active_chat" };
  }
  if (
    input.lastWakeMs !== null &&
    input.nowMs - input.lastWakeMs < cfg.minCooldownMin * 60_000
  ) {
    return { allowed: false, blockReason: "cooldown" };
  }
  if (
    input.lastPulseEvalMs !== null &&
    input.nowMs - input.lastPulseEvalMs < cfg.intervalMin * 60_000
  ) {
    return { allowed: false, blockReason: "interval_not_due" };
  }
  return { allowed: true };
}

function formatDurationHours(ms: number): string {
  if (ms < 60 * 60_000) {
    return `${Math.max(1, Math.round(ms / 60_000))} 分钟`;
  }
  const hours = ms / 3_600_000;
  if (hours < 24) {
    return `${hours.toFixed(1).replace(/\.0$/, "")} 小时`;
  }
  const days = Math.floor(hours / 24);
  const remHours = Math.round(hours - days * 24);
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

function clipClean(raw: string, maxChars: number): string {
  const normalized = redactSecrets(raw).text.replace(/\s+/g, " ").trim();
  const clipped =
    normalized.length <= maxChars
      ? normalized
      : `${normalized.slice(0, Math.max(12, maxChars - 1))}…`;
  // 先截断再消毒，防止 slice 将代理对 emoji 劈成孤立 UTF-16 代理字符
  return sanitizeUnicode(clipped);
}

/** 渲染纯客观 `<pulse_snapshot>`（零浮点数、零拟人心理判断） */
export function renderPulseSnapshot(input: PulseSnapshotInput): string {
  const dt = localDateTime(input.nowMs, input.timeZone).slice(0, 16);
  const day = localDay(input.nowMs, input.timeZone);
  const weekday = weekdayOfDay(day);
  const refInteractionMs = input.lastInteractionMs ?? input.lastUserMessageMs;
  const gapText =
    refInteractionMs !== null && refInteractionMs <= input.nowMs
      ? formatDurationHours(input.nowMs - refInteractionMs)
      : "暂无近期对话记录";

  const lines: string[] = [
    "<pulse_snapshot>",
    `当前时刻：${dt}（${weekday}）`,
    `距上次互动：${gapText}`,
    `门状态：${input.doorState}（今日剩余主动唤醒额度：${input.wakeBudgetRemaining} 次）`,
  ];
  if (input.userUndisturbed) {
    lines.push("对方当前状态：已开启勿扰（想独处）");
  }
  if (typeof input.solitudeBudgetRemaining === "number") {
    const soloGap =
      input.lastSolitudeMs !== undefined &&
      input.lastSolitudeMs !== null &&
      input.lastSolitudeMs <= input.nowMs
        ? `，距上次独处 ${formatDurationHours(input.nowMs - input.lastSolitudeMs)}`
        : "";
    lines.push(`今日剩余独处额度：${input.solitudeBudgetRemaining} 次${soloGap}`);
  }

  if (typeof input.recent7dActiveDaysInSlot === "number") {
    lines.push(`过去 7 天此时段（±1h）对方活跃天数：${input.recent7dActiveDaysInSlot}/7 天`);
  }
  if (input.lastProactiveUnanswered) {
    lines.push("上次主动唤醒状态：对方尚未回复");
  }

  // 先放静态背景（state / open / 精简近 2 句聊尾），再把此刻新变化与防抖轨迹压在底部，避免旧收尾话淹没新信号
  const states = (input.activeStateItems ?? []).slice(0, 6).map((s) => clipClean(s, 90)).filter(Boolean);
  if (states.length > 0) {
    lines.push("背景状态（core/state.md）：");
    for (const s of states) lines.push(`- ${s}`);
  }

  const opens = (input.openItems ?? []).slice(0, 5).map((s) => clipClean(s, 90)).filter(Boolean);
  if (opens.length > 0) {
    lines.push("未完挂念与想做的事（core/open.md）：");
    for (const s of opens) lines.push(`- ${s}`);
  }

  const tail = (input.recentConversationTail ?? []).slice(-2).map((s) => clipClean(s, 80)).filter(Boolean);
  if (tail.length > 0) {
    lines.push("上一段对话收尾（仅供参考，非长期禁令）：");
    for (const t of tail) lines.push(`- ${t}`);
  }

  if (input.userMoodText && input.userMoodText.trim()) {
    lines.push(`对方当前状态签：${clipClean(input.userMoodText, 80)}`);
  }
  if (input.residentMoodNote && input.residentMoodNote.trim()) {
    lines.push(`当前个签/门牌：${clipClean(input.residentMoodNote, 80)}`);
  }
  if (input.perceptionLine && input.perceptionLine.trim()) {
    lines.push(`此刻环境与余光：${clipClean(input.perceptionLine, 260)}`);
  }

  const pendingSignals: string[] = [];
  if (input.unreadDoorNotesCount > 0) {
    pendingSignals.push(`未读门缝纸条 ${input.unreadDoorNotesCount} 条`);
  }
  for (const s of input.pendingRelationSignals ?? []) {
    const clean = clipClean(s, 100);
    if (clean) pendingSignals.push(clean);
  }
  if (pendingSignals.length > 0) {
    lines.push(`待处理关系事件：${pendingSignals.join("；")}`);
  }

  const dates = (input.upcomingDates ?? []).slice(0, 4).map((d) => clipClean(d, 100)).filter(Boolean);
  if (dates.length > 0) {
    lines.push(`今明重要日子：${dates.join("；")}`);
  }

  const wakes = (input.todayWakes ?? []).slice(-5);
  if (wakes.length > 0) {
    const silentCount = wakes.filter((w) => w.outcome === "silent").length;
    lines.push(
      silentCount > 0
        ? `今日已触发唤醒轨迹（共 ${wakes.length} 次，其中 ${silentCount} 次选择沉默）：`
        : `今日已触发唤醒轨迹（共 ${wakes.length} 次）：`,
    );
    for (const w of wakes) {
      const outLabel =
        w.outcome === "replied" ? "已开口" : w.outcome === "silent" ? "选择沉默" : "执行异常";
      lines.push(`- ${w.timeText}｜${clipClean(w.reasonSummary, 100)}（结果：${outLabel}）`);
    }
  } else {
    lines.push("今日已触发唤醒轨迹：无");
  }

  lines.push("</pulse_snapshot>");
  return lines.join("\n");
}

function buildSnapshotSummary(input: PulseSnapshotInput): string {
  const refMs = input.lastInteractionMs ?? input.lastUserMessageMs;
  const gap = refMs !== null && refMs <= input.nowMs ? `距上次互动约 ${formatDurationHours(input.nowMs - refMs)}` : "暂无近期互动";
  const parts: string[] = [gap];
  if (input.unreadDoorNotesCount > 0) parts.push(`未读纸条 ${input.unreadDoorNotesCount} 条`);
  if (input.upcomingDates && input.upcomingDates.length > 0) parts.push(`重要日子 ${input.upcomingDates.length} 条`);
  if (input.perceptionLine && input.perceptionLine.trim()) {
    parts.push(clipClean(input.perceptionLine, 80));
  }
  return parts.join("；");
}

/** 构造纯客观、绝不替 AI 宣布内心感受的周期唤醒原因 */
export function buildPulseWakeReason(input: PulseSnapshotInput): string {
  const summary = buildSnapshotSummary(input);
  return `周期处境巡检（${summary}），当前余光与近期状态供参考`;
}

function combineTimeoutSignal(outer: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timerSignal = AbortSignal.timeout(Math.max(100, timeoutMs));
  if (!outer) return timerSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([outer, timerSignal]);
  }
  return timerSignal;
}

export async function evaluatePulseWakeGate(
  deps: {
    promptsDir: string;
    decisionClient?: DecisionClient;
    /** 可选次级轻模型兜底（如显式配置的 digest 摘要槽位）：主 decision 不可用时再判一次，绝不回落至昂贵 chat 槽位 */
    fallbackDecisionClient?: DecisionClient;
    pulseConfig?: Partial<PulseConfig>;
  },
  input: PulseSnapshotInput,
  opts?: { signal?: AbortSignal },
): Promise<PulseEvaluationResult> {
  const cfg = mergePulseConfig(deps.pulseConfig);
  const ts = new Date(input.nowMs).toISOString();
  const snapshotSummary = buildSnapshotSummary(input);

  const hard = evaluatePulseHardGate(input, cfg);
  if (!hard.allowed) {
    return {
      action: "blocked",
      blockReason: hard.blockReason,
      logEntry: {
        ts,
        mode: cfg.mode,
        gatePassed: false,
        blockReason: hard.blockReason,
        snapshotSummary,
      },
    };
  }

  const candidates = [deps.decisionClient, deps.fallbackDecisionClient].filter(
    (c): c is DecisionClient => Boolean(c),
  );
  if (candidates.length === 0) {
    return {
      action: "fallback",
      fallbackReason: "decision_unconfigured",
      logEntry: {
        ts,
        mode: cfg.mode,
        gatePassed: false,
        fallback: "decision_unconfigured",
        snapshotSummary,
      },
    };
  }

  let spec = DEFAULT_WAKE_GATE_SPEC;
  try {
    const loaded = await readPrompt(deps.promptsDir, "wake-gate.md");
    spec = parseWakeGatePrompt(loaded.body);
  } catch {
    spec = DEFAULT_WAKE_GATE_SPEC;
  }

  const snapshotText = renderPulseSnapshot(input);
  const questions: Record<string, DecisionQuestion> = {
    worth_reaching_out: {
      type: "noul",
      instructions: spec.instructions,
      criteria: {
        true_description: spec.trueDescription,
        false_description: spec.falseDescription,
      },
    },
  };

  let lastFailureReason = "decision_unconfigured";
  for (let i = 0; i < candidates.length; i++) {
    if (opts?.signal?.aborted) {
      lastFailureReason = "aborted";
      break;
    }
    const client = candidates[i]!;
    try {
      const res = await client.decide({
        purpose: "pulse_gate",
        input: snapshotText,
        questions,
        signal: combineTimeoutSignal(opts?.signal, cfg.timeoutMs),
      });
      const rawScore = res.answers.worth_reaching_out?.noul;
      if (typeof rawScore !== "number" || !Number.isFinite(rawScore)) {
        lastFailureReason = "invalid_decision_score";
        continue;
      }

      const score = Math.max(0, Math.min(1, Number(rawScore.toFixed(4))));
      const backend = res.backend || undefined;
      const passed = score >= cfg.threshold;
      if (!passed) {
        return {
          action: "skip",
          score,
          logEntry: {
            ts,
            mode: cfg.mode,
            gatePassed: false,
            ...(backend ? { backend } : {}),
            scores: { worth_reaching_out: score },
            snapshotSummary,
          },
        };
      }

      const wakeReason = buildPulseWakeReason(input);
      if (cfg.mode === "shadow") {
        return {
          action: "shadow_pass",
          score,
          wakeReason,
          logEntry: {
            ts,
            mode: cfg.mode,
            gatePassed: true,
            ...(backend ? { backend } : {}),
            scores: { worth_reaching_out: score },
            snapshotSummary,
            wakeReason,
            outcome: "shadow_pass",
          },
        };
      }

      return {
        action: "wake",
        score,
        wakeReason,
        logEntry: {
          ts,
          mode: cfg.mode,
          gatePassed: true,
          ...(backend ? { backend } : {}),
          scores: { worth_reaching_out: score },
          snapshotSummary,
          wakeReason,
        },
      };
    } catch (err) {
      const s = sanitizeLogError(err);
      lastFailureReason = `decision_error: ${clipClean(s.code ?? s.name, 64)}`;
    }
  }

  return {
    action: "fallback",
    fallbackReason: lastFailureReason,
    logEntry: {
      ts,
      mode: cfg.mode,
      gatePassed: false,
      fallback: lastFailureReason,
      snapshotSummary,
    },
  };
}

/** 构造纯客观、引导主模型安静自处的独处轮唤醒原因 */
export function buildSolitudeWakeReason(input: PulseSnapshotInput): string {
  const summary = buildSnapshotSummary(input);
  return `独处自处轮（${summary}），此刻适合安静忙自己的事，做完可直接用 <aside>...</aside> 留一句心里话或 <aside></aside> 保持安静`;
}

/** 独处轨第 2 层门控（评估 `# worth_solo_action`），独立冷却与额度，与主动联系轨互补 */
export async function evaluateSolitudeWakeGate(
  deps: {
    promptsDir: string;
    decisionClient?: DecisionClient;
    fallbackDecisionClient?: DecisionClient;
    pulseConfig?: Partial<PulseConfig>;
  },
  input: PulseSnapshotInput & {
    solitudeBudgetRemaining: number;
    lastSolitudeMs: number | null;
    lastSolitudeEvalMs: number | null;
  },
  opts?: { signal?: AbortSignal },
): Promise<PulseEvaluationResult> {
  const cfg = mergePulseConfig(deps.pulseConfig);
  const solCfg = cfg.solitude!;
  const ts = new Date(input.nowMs).toISOString();
  const snapshotSummary = buildSnapshotSummary(input);

  const hard = evaluateSolitudeHardGate(
    {
      nowMs: input.nowMs,
      inSleepWindow: input.inSleepWindow,
      doorState: input.doorState,
      inResidentDnd: input.inResidentDnd,
      cinemaActive: input.cinemaActive,
      proactiveEnabled: input.proactiveEnabled,
      solitudeBudgetRemaining: input.solitudeBudgetRemaining,
      lastUserMessageMs: input.lastUserMessageMs,
      lastSolitudeMs: input.lastSolitudeMs,
      lastSolitudeEvalMs: input.lastSolitudeEvalMs,
      lastWakeMs: input.lastWakeMs,
      timeZone: input.timeZone,
    },
    cfg,
  );
  if (!hard.allowed) {
    return {
      action: "blocked",
      blockReason: hard.blockReason,
      logEntry: {
        ts,
        mode: cfg.mode,
        track: "solitude",
        gatePassed: false,
        blockReason: hard.blockReason,
        snapshotSummary,
      },
    };
  }

  const candidates = [deps.decisionClient, deps.fallbackDecisionClient].filter(
    (c): c is DecisionClient => Boolean(c),
  );
  if (candidates.length === 0) {
    return {
      action: "fallback",
      fallbackReason: "decision_unconfigured",
      logEntry: {
        ts,
        mode: cfg.mode,
        track: "solitude",
        gatePassed: false,
        fallback: "decision_unconfigured",
        snapshotSummary,
      },
    };
  }

  let spec = DEFAULT_SOLO_GATE_SPEC;
  try {
    const loaded = await readPrompt(deps.promptsDir, "wake-gate.md");
    spec = parseSoloGatePrompt(loaded.body);
  } catch {
    spec = DEFAULT_SOLO_GATE_SPEC;
  }

  const snapshotText = renderPulseSnapshot(input);
  const questions: Record<string, DecisionQuestion> = {
    worth_solo_action: {
      type: "noul",
      instructions: spec.instructions,
      criteria: {
        true_description: spec.trueDescription,
        false_description: spec.falseDescription,
      },
    },
  };

  let lastFailureReason = "decision_unconfigured";
  for (let i = 0; i < candidates.length; i++) {
    if (opts?.signal?.aborted) {
      lastFailureReason = "aborted";
      break;
    }
    const client = candidates[i]!;
    try {
      const res = await client.decide({
        purpose: "pulse_gate",
        input: snapshotText,
        questions,
        signal: combineTimeoutSignal(opts?.signal, cfg.timeoutMs),
      });
      const rawScore = res.answers.worth_solo_action?.noul;
      if (typeof rawScore !== "number" || !Number.isFinite(rawScore)) {
        lastFailureReason = "invalid_decision_score";
        continue;
      }

      const score = Math.max(0, Math.min(1, Number(rawScore.toFixed(4))));
      const backend = res.backend || undefined;
      const passed = score >= solCfg.threshold;
      if (!passed) {
        return {
          action: "skip",
          score,
          logEntry: {
            ts,
            mode: cfg.mode,
            track: "solitude",
            gatePassed: false,
            ...(backend ? { backend } : {}),
            scores: { worth_solo_action: score },
            snapshotSummary,
          },
        };
      }

      const wakeReason = buildSolitudeWakeReason(input);
      if (cfg.mode === "shadow") {
        return {
          action: "shadow_pass",
          score,
          wakeReason,
          logEntry: {
            ts,
            mode: cfg.mode,
            track: "solitude",
            gatePassed: true,
            ...(backend ? { backend } : {}),
            scores: { worth_solo_action: score },
            snapshotSummary,
            wakeReason,
            outcome: "shadow_pass",
          },
        };
      }

      return {
        action: "wake",
        score,
        wakeReason,
        logEntry: {
          ts,
          mode: cfg.mode,
          track: "solitude",
          gatePassed: true,
          ...(backend ? { backend } : {}),
          scores: { worth_solo_action: score },
          snapshotSummary,
          wakeReason,
        },
      };
    } catch (err) {
      const s = sanitizeLogError(err);
      lastFailureReason = `decision_error: ${clipClean(s.code ?? s.name, 64)}`;
    }
  }

  return {
    action: "fallback",
    fallbackReason: lastFailureReason,
    logEntry: {
      ts,
      mode: cfg.mode,
      track: "solitude",
      gatePassed: false,
      fallback: lastFailureReason,
      snapshotSummary,
    },
  };
}

/** 追加写入 `<dataDir>/logs/pulse.jsonl`（超 2MB 自动轮转为 `pulse.jsonl.1`） */
export async function appendPulseLog(
  dataDir: string,
  entry: PulseLogEntry,
  enabled: boolean,
  logger: RuntimeLogger = noopLogger,
): Promise<void> {
  if (!enabled) return;
  const logPath = path.join(dataDir, PULSE_LOG_REL);
  try {
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    try {
      const st = await fs.stat(logPath);
      if (st.size >= PULSE_LOG_MAX_BYTES) {
        const rotated = `${logPath}.1`;
        await fs.rm(rotated, { force: true });
        await fs.rename(logPath, rotated);
      }
    } catch {
      // 文件不存在忽略
    }
    await fs.appendFile(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (err) {
    const s = sanitizeLogError(err, dataDir);
    logger.warn("pulse", "pulse.log_write_failed", "写入 pulse.jsonl 失败，已忽略", {
      code: s.code ?? s.name,
      meta: { error: s },
    });
  }
}

/** 读取只读调试视图（供 GET /api/v1/pulse 使用，绝不送入主聊天 UI） */
export async function readPulseDebugView(
  dataDir: string,
  cfgInput?: Partial<PulseConfig>,
  limit = 20,
): Promise<PulseDebugView> {
  const config = mergePulseConfig(cfgInput);
  const capped = Math.max(1, Math.min(100, Math.floor(limit)));
  const logPath = path.join(dataDir, PULSE_LOG_REL);
  const stats = {
    total: 0,
    passed: 0,
    blocked: 0,
    skipped: 0,
    shadowPassed: 0,
    replied: 0,
    silent: 0,
    errors: 0,
    fallbacks: 0,
  };
  let entries: PulseLogEntry[] = [];
  try {
    const raw = await fs.readFile(logPath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as PulseLogEntry;
        if (!parsed || typeof parsed !== "object" || typeof parsed.ts !== "string") continue;
        stats.total++;
        if (parsed.blockReason) stats.blocked++;
        else if (parsed.fallback) stats.fallbacks++;
        else if (parsed.gatePassed) {
          stats.passed++;
          if (parsed.outcome === "shadow_pass") stats.shadowPassed++;
          else if (parsed.outcome === "replied") stats.replied++;
          else if (parsed.outcome === "silent") stats.silent++;
          else if (parsed.outcome === "error") stats.errors++;
        } else {
          stats.skipped++;
        }
        entries.push(parsed);
      } catch {
        // 忽略单行损坏日志
      }
    }
  } catch {
    entries = [];
  }

  return {
    config,
    recent: entries.slice(-capped).reverse(),
    stats,
  };
}
