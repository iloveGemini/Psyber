import type { Clock } from "../core/clock.ts";
import { localDateTime } from "../core/clock.ts";
import { mergeCircadianConfig, mergePerceptionConfig, type PsyberConfig } from "../core/config.ts";
import {
  RESIDENT_TRIGGER_EVENTS,
  ScheduleError,
  TRIGGER_DESK_CATEGORIES,
  TRIGGER_WEATHER_KINDS,
  parseResidentSchedule,
  type ResidentScheduleStore,
  type ResidentTriggerRule,
} from "../mood/schedule.ts";
import type { ScheduleCardRecord, ToolRegistry } from "../tools/registry.ts";

export interface RegisterScheduleToolDeps {
  clock: Clock;
  getConfig: () => PsyberConfig;
  scheduleStore: ResidentScheduleStore;
  onScheduleUpdated: () => void;
}

function formatTriggerSummary(t: ResidentTriggerRule): string {
  const parts: string[] = [`[${t.id}]`, t.on];
  const m = t.match;
  if (m) {
    const conds: string[] = [];
    if (m.value) conds.push(`value=${m.value}`);
    if (m.minMinutes !== undefined) conds.push(`>=${m.minMinutes}m`);
    if (m.fromBusyMin !== undefined) conds.push(`忙满${m.fromBusyMin}m`);
    if (m.category) conds.push(`类=${m.category}`);
    if (m.weatherKinds?.length) conds.push(`天气=${m.weatherKinds.join("/")}`);
    if (conds.length) parts.push(`(${conds.join(", ")})`);
  }
  if (t.between) parts.push(`${t.between.from}–${t.between.to}`);
  parts.push(t.once ? "一次性" : `冷却${t.cooldownMin}m`);
  parts.push(t.note);
  return parts.join(" ");
}

export function formatScheduleView(deps: RegisterScheduleToolDeps): string {
  const cfg = deps.getConfig();
  const c = mergeCircadianConfig(cfg.circadian);
  const p = mergePerceptionConfig(cfg.perception);
  const nowMs = deps.clock.now();
  const tz = cfg.timezone;
  const view = deps.scheduleStore.buildReadOnlyView({
    nowMs,
    timeZone: tz,
    dailyWakeBudget: c.dailyWakeBudget ?? 5,
  });

  const out: string[] = [
    `当前时区：${tz}（此刻 ${localDateTime(nowMs, tz)}）`,
  ];

  if (!view.schedule) {
    out.push("现行作息：还没排过作息。");
  } else {
    const sc = view.schedule;
    out.push(
      `每天定点：${
        sc.daily.length
          ? sc.daily.map((d) => `${d.at}${d.note ? ` ${d.note}` : ""}`).join("；")
          : "没有"
      }`,
    );
    out.push(
      `一次性闹钟：${
        sc.alarms.length
          ? sc.alarms
              .map((a) => `[${a.id}]${a.mode === "solitude" ? "[独处]" : ""} ${a.atText} ${a.note}`)
              .join("；")
          : "没有"
      }`,
    );
    out.push(
      `我的勿扰时段：${
        sc.dnd.length
          ? sc.dnd
              .map((r) => {
                const ex =
                  r.except?.urgent === true
                    ? "（例外：急事可叫醒）"
                    : r.except?.urgent === false
                      ? "（例外：用户消息可叫醒）"
                      : "（无例外，出勿扰再看）";
                return `${r.when.time.from}–${r.when.time.to}${r.note ? ` ${r.note}` : ""}${ex}`;
              })
              .join("；")
          : "没有"
      }`,
    );
    out.push(
      `感知条件触发器：${
        sc.triggers.length
          ? sc.triggers.map((t) => formatTriggerSummary(t)).join("；")
          : "没有"
      }`,
    );
    if (view.why) {
      out.push(`上次这么排的理由：${view.why}`);
    }
  }

  const enabledPerception: string[] = [];
  const availableTriggerEvents: string[] = [];
  if (p.enabled) {
    if (p.desk.enabled) {
      enabledPerception.push("desk（桌面忙闲/锁屏/通话）");
      availableTriggerEvents.push(
        "desk.locked",
        "desk.unlocked",
        "desk.idle",
        "desk.active_streak",
        "desk.call_started",
        "desk.call_ended",
      );
    }
    if (p.place.enabled) {
      enabledPerception.push("place（语义地点）");
      availableTriggerEvents.push("place.entered", "place.left");
    }
    if (p.phone.enabled) {
      enabledPerception.push("phone（手机专注态）");
      availableTriggerEvents.push("phone.focus_started", "phone.focus_ended");
    }
    if (p.weather.enabled) {
      enabledPerception.push("weather（天气剧变）");
      availableTriggerEvents.push("weather.changed");
    }
    if (p.music.enabled) {
      enabledPerception.push("music（音乐两态）");
      availableTriggerEvents.push("music.started", "music.stopped");
    }
    if (p.routine.enabled) {
      enabledPerception.push("routine（起床/睡前/低电节律）");
      availableTriggerEvents.push("routine.woke_up", "routine.bedtime_ready", "routine.low_battery");
    }
    if (p.ambient.enabled) {
      enabledPerception.push("ambient（时区/节假日/AQI）");
      availableTriggerEvents.push("ambient.timezone_changed");
    }
    if (p.presence.enabled) enabledPerception.push("presence（多端在场感）");
    if (p.calendarBusy.enabled) {
      enabledPerception.push("calendar_busy（脱敏日程忙闲）");
      availableTriggerEvents.push("calendar.busy_started", "calendar.busy_ended");
    }
    if (p.habit.enabled) {
      enabledPerception.push("habit（作息与互动节律基线）");
      availableTriggerEvents.push("habit.stay_up_late", "habit.unusually_quiet", "habit.first_active");
    }
  }
  out.push(
    `当前已开启感知源：${
      enabledPerception.length > 0 ? enabledPerception.join("、") : "未开启（感知条件触发器暂不会收到信号）"
    }`,
  );
  if (availableTriggerEvents.length > 0) {
    out.push(`当前可监听的感知事件：${availableTriggerEvents.join(" / ")}`);
  }
  if (p.enabled && p.habit.enabled) {
    out.push(
      "其中 habit 事件语义：habit.stay_up_late = 晚于平时收尾时段仍在活跃（熬夜/晚睡）；habit.unusually_quiet = 高频互动时段后半段持续静默满 3 小时；habit.first_active = 当日（04:00 起）首次活跃。",
    );
  }

  out.push(
    `下次唤醒：${
      view.nextWake
        ? `${view.nextWake.dueText}（${view.nextWake.by === "alarm" ? "闹钟" : "定点"}${view.nextWake.note ? `：${view.nextWake.note}` : ""}）`
        : "没有排着的"
    }`,
  );
  out.push(
    `今天主动唤醒额度：${view.budget.used}/${view.budget.limit}（闹钟、定点、感知触发器、闲置心跳在我没醒着时叫醒各花一次；到点时 30 分钟内刚聊过、出勿扰回复消息、睡前整理不花额度）`,
  );
  if (!c.proactiveEnabled) {
    out.push("护栏状态：用户当前暂停了主动唤醒（正常聊天、睡前整理与出勿扰回复不受影响）。");
  }
  if (view.inDnd) {
    out.push(
      `当前正处自设勿扰时段${view.dndPendingCount > 0 ? `，已暂缓 ${view.dndPendingCount} 条未回复消息，出勿扰后会自动唤醒查看` : ""}。`,
    );
  }

  out.push(
    "",
    "快捷增量闹钟（只传 addAlarm，不清空现有 daily / dnd / triggers / 其他闹钟）：",
    "- addAlarm：{ inMinutes?: 1..10080, at?: \"YYYY-MM-DD HH:mm\", note, mode?: \"chat\" | \"solitude\" }；inMinutes 与 at 二选一；mode=\"solitude\" 为独处自约闹钟（到点安静忙自己的事，无视用户勿扰）。",
    "",
    "全量重排作息说明（传 schedule + why 全量替换，没写的会被清空）：",
    "- daily：每天定点 [{ at, note? }]，at 用 24 小时制 HH:mm（如 21:30）。",
    "- alarms：一次性闹钟 [{ id?, at, note, mode? }]，at 用本地时间（如 2026-11-30 19:00 或 ISO 8601）；mode 可选 chat（默认）或 solitude（独处）；保留已有闹钟须原样带回 id。",
    "- dnd：我的定时勿扰 [{ when: { time: { from, to } }, except?: { urgent?: boolean }, note? }]（HH:mm，可跨零点）。不写 except 表示勿扰时段内用户消息照常落盘但不立刻叫醒、出勿扰再醒来看；except: { urgent: true } 表示仅标急时立刻叫醒。",
    `- triggers：感知条件唤醒 [{ id?, on, match?, between?, cooldownMin?, once?, note }]；on 可选 ${RESIDENT_TRIGGER_EVENTS.join(" / ")}；match 可选 { value, minMinutes, fromBusyMin, category, weatherKinds }；desk.active_streak 必填 match.minMinutes；cooldownMin 默认 180（30..1440）；once: true 表示命中一次后自动失效；note 是留给醒来时的自己的提示便签（必填，写清为什么让这个信号叫醒自己、醒来打算做什么；暂时没想好也可以写“醒来看看再说”）；保留已有触发器须原样带回 id。`,
  );

  return out.join("\n");
}

/**
 * 注册 Tier 3 自主作息管理工具 `schedule`（参考 Psyche 设计）：
 * - 不传 schedule 与 addAlarm：查看现行作息、下次唤醒、今日额度、勿扰状态与字段说明；
 * - 传 addAlarm：轻量增量新增一条临时一次性闹钟（支持 inMinutes / at 与 mode="solitude"），不覆盖既有作息；
 * - 传 schedule + why：全量替换 Psyber 自己的作息（daily / alarms / dnd / triggers），实时生效并重排精准定时器。
 */
export function registerScheduleTool(
  registry: ToolRegistry,
  deps: RegisterScheduleToolDeps,
): void {
  registry.register({
    name: "schedule",
    tier: 3,
    security: "auto",
    description:
      "查看或管理我的自主作息与临时唤醒（每天定点 daily、一次性闹钟 alarms、我的勿扰时段 dnd、感知条件触发器 triggers）。不传参查看现行作息；只传 addAlarm 轻量增量设一条临时闹钟（支持 inMinutes 与独处 mode）；传 schedule + why 全量替换。",
    tags: [
      "schedule",
      "alarm",
      "timer",
      "reminder",
      "daily",
      "dnd",
      "trigger",
      "perception",
      "circadian",
      "solitude",
      "作息",
      "闹钟",
      "定时",
      "提醒",
      "定点",
      "勿扰",
      "触发器",
      "感知",
      "独处",
    ],
    parameters: {
      type: "object",
      properties: {
        addAlarm: {
          type: "object",
          description:
            "轻量增量新增一条临时一次性闹钟（不覆盖现有的 daily / dnd / triggers / 其他闹钟）。适合临时想过一会儿拉醒自己或给自己留一段独处时间。",
          properties: {
            inMinutes: {
              type: "integer",
              description: "多少分钟后唤醒自己（1..10080，与 at 二选一）",
            },
            at: {
              type: "string",
              description: "具体未来时刻：YYYY-MM-DD HH:mm 或 ISO 8601（与 inMinutes 二选一）",
            },
            note: {
              type: "string",
              description: "到点提醒自己的事由（必填，最多 240 字）",
            },
            mode: {
              type: "string",
              enum: ["chat", "solitude"],
              description:
                "chat=常规唤醒（默认）；solitude=独处自约闹钟（到点安静忙自己的事，即使对方挂勿扰也会准时醒来）",
            },
          },
          required: ["note"],
        },
        schedule: {
          type: "object",
          description: "要全量重排作息时传入（未传字段会清空）；仅追加一条临时闹钟请改用 addAlarm；均省略表示查看现行作息",
          properties: {
            daily: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  at: { type: "string", description: "24 小时制 HH:mm，如 21:30" },
                  note: { type: "string", description: "到点事由（可选，最多 240 字）" },
                },
                required: ["at"],
              },
            },
            alarms: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "保留已有闹钟时原样带回；新增可省略" },
                  at: {
                    type: "string",
                    description: "未来时间：YYYY-MM-DD HH:mm 或 ISO 8601（如 2026-11-30T19:00）",
                  },
                  note: { type: "string", description: "到点提醒自己的事由（必填，最多 240 字）" },
                  mode: {
                    type: "string",
                    enum: ["chat", "solitude"],
                    description: "chat=常规唤醒（默认）；solitude=独处自约闹钟",
                  },
                },
                required: ["at", "note"],
              },
            },
            dnd: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  when: {
                    type: "object",
                    properties: {
                      time: {
                        type: "object",
                        properties: {
                          from: { type: "string", description: "开始时刻 HH:mm" },
                          to: { type: "string", description: "结束时刻 HH:mm（可跨零点）" },
                        },
                        required: ["from", "to"],
                      },
                    },
                    required: ["time"],
                  },
                  except: {
                    type: "object",
                    properties: {
                      urgent: {
                        type: "boolean",
                        description: "true 表示仅标急时立刻叫醒；false 表示用户消息都立刻叫醒；省略 except 表示都不立刻叫醒",
                      },
                    },
                  },
                  note: { type: "string", description: "勿扰事由备注（可选）" },
                },
                required: ["when"],
              },
            },
            triggers: {
              type: "array",
              description: "按客观感知边沿或持续状态唤醒自己的条件规则（零预设，完全自主决定）",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "保留已有触发器时原样带回；新增可省略" },
                  on: {
                    type: "string",
                    enum: [...RESIDENT_TRIGGER_EVENTS],
                    description: "监听的感知事件类型",
                  },
                  match: {
                    type: "object",
                    properties: {
                      value: {
                        type: "string",
                        description: "语义值匹配（如 place 的 home/work/out，或 phone 的 work/driving）",
                      },
                      minMinutes: {
                        type: "integer",
                        description: "持续或空闲最低分钟数（desk.active_streak 必填，如 180）",
                      },
                      fromBusyMin: {
                        type: "integer",
                        description: "锁屏或空闲前刚结束的连续忙碌最低分钟数（如 45）",
                      },
                      category: {
                        type: "string",
                        enum: [...TRIGGER_DESK_CATEGORIES],
                        description: "桌面活动粗分类（coding/meeting/browser/media/chat/writing/other/any）",
                      },
                      weatherKinds: {
                        type: "array",
                        items: { type: "string", enum: [...TRIGGER_WEATHER_KINDS] },
                        description: "天气剧变类型列表（如 [\"rain\", \"storm\", \"temp_drop\"]）",
                      },
                    },
                  },
                  between: {
                    type: "object",
                    properties: {
                      from: { type: "string", description: "生效起始 HH:mm" },
                      to: { type: "string", description: "生效结束 HH:mm（可跨零点）" },
                    },
                    required: ["from", "to"],
                  },
                  cooldownMin: {
                    type: "integer",
                    description: "最短冷却分钟数（默认 180，范围 30..1440）",
                  },
                  once: {
                    type: "boolean",
                    description: "true 表示一次性条件唤醒（命中一次后自动失效）",
                  },
                  note: {
                    type: "string",
                    description:
                      "命中唤醒时递回给自己的提示便签（必填，最多 240 字）：写清为什么让这个信号叫醒自己、醒来打算做什么；暂时没想好也可以写“醒来看看再说”",
                  },
                },
                required: ["on", "note"],
              },
            },
          },
        },
        why: {
          type: "string",
          description: "传 schedule 全量重排作息时必填：为什么这么排（使用 addAlarm 时可省略）",
        },
      },
    },
    execute: async (args, ctx) => {
      const hasAddAlarm = args.addAlarm !== undefined && args.addAlarm !== null;
      const hasSchedule = args.schedule !== undefined && args.schedule !== null;

      if (hasAddAlarm && hasSchedule) {
        return {
          ok: false,
          output: "addAlarm 与 schedule 请分开调用：只需加一条临时闹钟时只传 addAlarm 即可。",
        };
      }

      if (hasAddAlarm) {
        if (typeof args.addAlarm !== "object" || Array.isArray(args.addAlarm)) {
          return { ok: false, output: "addAlarm 应为对象 { inMinutes? / at?, note, mode? }。" };
        }
        const a = args.addAlarm as Record<string, unknown>;
        const cfg = deps.getConfig();
        const nowMs = deps.clock.now();
        try {
          const created = deps.scheduleStore.addOneShotAlarm({
            inMinutes: a.inMinutes as number | undefined,
            at: a.at as string | number | undefined,
            note: typeof a.note === "string" ? a.note : "",
            mode: a.mode as "chat" | "solitude" | undefined,
            nowMs,
            timeZone: cfg.timezone,
          });
          deps.onScheduleUpdated();
          const atText = localDateTime(created.at, cfg.timezone);
          const card: ScheduleCardRecord = {
            kind: "add_alarm",
            alarmId: created.id,
            at: created.at,
            atText,
            mode: created.mode ?? "chat",
            note: created.note,
            updatedAt: nowMs,
          };
          if (!ctx.scheduleCards) ctx.scheduleCards = [];
          ctx.scheduleCards.push(card);
          ctx.onScheduleCard?.({ ...card });
          const modeTag = created.mode === "solitude" ? "（独处自约）" : "";
          return {
            ok: true,
            output: `已新增临时闹钟 [${created.id}]${modeTag}：${atText}｜${created.note}\n\n${formatScheduleView(deps)}`,
          };
        } catch (err) {
          if (err instanceof ScheduleError) {
            return { ok: false, output: err.message };
          }
          throw err;
        }
      }

      if (!hasSchedule) {
        return { ok: true, output: formatScheduleView(deps) };
      }

      const why = typeof args.why === "string" ? args.why.trim() : "";
      if (!why) {
        return { ok: false, output: "排作息需要填写 why（为什么这么排）。" };
      }

      const cfg = deps.getConfig();
      const nowMs = deps.clock.now();
      try {
        const parsed = parseResidentSchedule(args.schedule, nowMs, cfg.timezone);
        const trimmedWhy = why.slice(0, 240);
        deps.scheduleStore.saveRecord({
          schedule: parsed,
          why: trimmedWhy,
          updatedAt: nowMs,
        });
        deps.onScheduleUpdated();
        const dailyList = parsed.daily ?? [];
        const alarmsList = parsed.alarms ?? [];
        const dndList = parsed.dnd ?? [];
        const triggersList = parsed.triggers ?? [];
        const summaryLines: string[] = [];
        if (dailyList.length > 0) {
          summaryLines.push(
            `每天定点：${dailyList.map((d) => `${d.at}${d.note ? ` ${d.note}` : ""}`).join("；")}`,
          );
        }
        if (alarmsList.length > 0) {
          summaryLines.push(
            `一次性闹钟：${alarmsList
              .map((a) => `${localDateTime(a.at, cfg.timezone)}${a.mode === "solitude" ? " [独处]" : ""} ${a.note}`)
              .join("；")}`,
          );
        }
        if (dndList.length > 0) {
          summaryLines.push(
            `勿扰时段：${dndList
              .map((r) => `${r.when.time.from}–${r.when.time.to}${r.note ? ` ${r.note}` : ""}`)
              .join("；")}`,
          );
        }
        if (triggersList.length > 0) {
          summaryLines.push(
            `感知触发：${triggersList.map((t) => `${t.on}${t.note ? ` ${t.note}` : ""}`).join("；")}`,
          );
        }
        const card: ScheduleCardRecord = {
          kind: "update_schedule",
          why: trimmedWhy,
          summaryLines: summaryLines.slice(0, 4),
          dailyCount: dailyList.length,
          alarmsCount: alarmsList.length,
          dndCount: dndList.length,
          triggersCount: triggersList.length,
          updatedAt: nowMs,
        };
        if (!ctx.scheduleCards) ctx.scheduleCards = [];
        ctx.scheduleCards.push(card);
        ctx.onScheduleCard?.({ ...card, summaryLines: card.summaryLines ? [...card.summaryLines] : undefined });
        return {
          ok: true,
          output: `作息已更新。\n\n${formatScheduleView(deps)}`,
        };
      } catch (err) {
        if (err instanceof ScheduleError) {
          return { ok: false, output: err.message };
        }
        throw err;
      }
    },
  });
}
