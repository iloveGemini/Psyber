# Spec 06 · 周期脉冲唤醒门控与 Psyber 自主决策规程（Pulse & Wake Gate）

> **状态**：现行活契约
> **版本**：v0.2（2026-12-17，同步实机校准修复、双轨独处脉冲 `worth_solo_action`、临时增量闹钟 `schedule.addAlarm` 与 `core/open.md` 升级）
> **上游契约**：[`CAPABILITIES.md`](../CAPABILITIES.md)（C4.1–C4.3, C5.1–C5.2, NG-1, NG-2, NG-4）· [`ARCHITECTURE.md`](../ARCHITECTURE.md) §2/§6.2 · [`03-boundaries-expression-activities.md`](03-boundaries-expression-activities.md) §3/§6.2
> **负责模块**：`server/src/mood/pulse.ts`、`prompts/wake-gate.md`、`server/src/extensions/schedule.ts`、`server/src/mood/schedule.ts`、`server/src/index.ts`

---

## 1. 设计背景与核心决议（为什么放弃 11 维浮点数值 `mind`）

在对比前代「11 维数值驱力 + 微分渐近方程」的线上运行基线与 Psyber 自身架构后，确立以下四条架构决议：

1. **告别手工拟合超参数，拥抱「确定性事实 + 轻量 Decision Gate + 主模型自主决策」**：
   - 纯数值公式难以理解真实语义（例如只能数出状态条目数，读不懂“对方下午两点面试、四点半大概率刚结束”或“状态签写着累瘫了此时不宜闲聊”），且换一种相处节奏就要重调数十个衰减常数与天花板；
   - Psyber 已在 [`prompts/recall-gate.md`](../../prompts/recall-gate.md) 与 [`prompts/memory-radar.md`](../../prompts/memory-radar.md) 中验证了 **`llm.slots.decision`（含 `noul` `## true` / `## false` 双边判据）** 的高性价比与高语义准确度，将其复用到主动唤醒门控上天然同构、可解释、可离线回放调优。
2. **明确裁剪冗余或违背中性初生原则的维度**：
   - **不设 `reflection`（自省）驱力**：Psyber 已有成熟的 `daily_wrapup` → `bedtime` + 快脑体检雷达 → `reflect_daily` / `reflect_weekly` 周期管线，额外加自省驱力只会打乱周期并造成夜间空醒；
   - **不设 `craving`（渴念）驱力**：既不宜在睡眠窗打扰对方，在线聊天又归 Context 自持，亲密感与关系形态由 `core/self.md`、`core/user.md`、`core/boundaries.md` 与共同记忆自然染色（C1.2）；
   - **不引入独立结转工具**：心境底色直接从真实对话尾声、门状态/门牌、边界事件与 `core/state.md` 采集，零额外 Tier 1/3 工具负担、零结转断档风险。
3. **与已落地的「余光感知 + `schedule.triggers`」分工协同**：
   - **明确事件与承诺**（到家了、连续写代码 3 小时、刚锁屏、天气突变、闹钟/定点）→ 由 Psyber 自己写进 `schedule`（`daily`/`alarms`/`triggers`）**零延迟确定性命中**；
   - **模糊时机与综合处境判断**（最近聊过但没约闹钟的事、平时常来今天很久没动静、结合当下桌面忙闲/位置/心绪判断此刻适不适合冒泡）→ 由本文定义的 **Pulse Wake Gate** 每 30 分钟综合评估，替代 `circadian.ts` 原有呆板的“距上次聊满 4 小时就唤醒”。
4. **严守 NG-4 与第一人称主权**：
   - 主陪伴 UI 绝不展示内部打分或数值；
   - Gate 仅作只读过滤，绝不替 Psyber 写心理台词或下达行动指令，只将客观处境摘要递给主模型由其自主拍板。

---

## 2. 统一唤醒优先级链与三层漏斗

在 [`server/src/index.ts`](../../server/src/index.ts) 的调度体系中，各路唤醒保持清晰优先级：

1. **走出自设勿扰 `dnd` 释放暂缓消息**（已有，不扣额度）
2. **Psyber 自约一次性闹钟 `alarms` / 每日定点 `daily`**（已有，显式约定优先）
3. **`bedtime` 睡前日结与通宵补跑**（由 `circadian.ts` 独占）
4. **感知条件触发器 `schedule.triggers`**（已落地，边沿事件实时评估）
5. **周期脉冲漏斗 `Pulse Wake Gate`**（本文规程，替代旧版 4 小时固定间隔 `proactive`）

```text
每 30 分钟心跳（tickHeartbeat）
  │
  ├─ 第 1 层：确定性硬门禁（0 Token · 代码秒拦）
  │    拦住所有“肯定不该动”的时刻 → 任一命中直接 idle，零模型调用
  │
  ├─ 第 2 层：环境 / 处境 / 心境客观采集 + Decision Gate（极低成本 · 只读）
  │    拼装纯客观 <pulse_snapshot> → 调 DecisionClient 评估 prompts/wake-gate.md
  │    → 低于阈值或 shadow 模式：写 logs/pulse.jsonl 后安静结束（主模型 0 消耗）
  │
  └─ 第 3 层：递客观材料给 Psyber 自主决策（主模型 wake 轮）
       → Psyber 自主决定：开口 / 递 ShareCard / 改 door / 调 schedule / 或 [SILENT]
       → 最终结果回写 logs/pulse.jsonl，供后续离线复盘调优
```

---

## 3. 三层执行细则

### 3.1 第 1 层：确定性硬门禁（0 Token）

满足以下任一条件立即返回 `idle`（不调用 Gate，不记失败）：
- `stopped`、处于 `memoryMcp` 出差互斥模式，或 `heartbeatInFlight` / `perceptionWakeInFlight` 正在执行中；
- `config.door.state !== "open"`（含 `quiet` / `closed` / `cooling_off` / `departed`；注：若关门态存在未读门缝纸条且希望放行看纸条，需单独显式白名单放行 `unreadDoorNotesCount > 0 && door.state === "closed"`）；
- 处于睡眠静默窗（`getSleepWindowStatus().inSleepWindow`）、Psyber 自设 `dnd` 时段、用户开启「勿扰」（`userStatus.undisturbed`）或观影伴看活跃期；
- `!circadian.proactiveEnabled`、`wakeBudgetRemaining <= 0` 或 `consecutiveUnansweredWakes >= 2`；
- 距上次用户消息 `< 30 分钟`（活跃对话中）或距上次主动唤醒 `< pulse.minCooldownMin`（默认 `120` 分钟）。

> 经第 1 层过滤后，每日实际进入第 2 层询问 Decision Gate 的次数通常仅为 **8~15 次**，成本极低。

### 3.2 第 2 层：客观材料采集（`<pulse_snapshot>`）与 Decision Gate

由 `index.ts` 只读组装快照注入 `mood/pulse.ts`（遵守 `mood/ -> core/` 单向依赖，绝不直接读 `memory/` 磁盘）：

| 维度 | 客观事实内容（纯清单，零浮点数，零拟人判断） | 解决什么问题 |
| :--- | :--- | :--- |
| **环境（余光感知）** | 复用 `PerceptionHub.renderContextLine()`：当前位置（含停留时长）、桌面忙闲/连续活跃与主类别/锁屏、手机专注态、当地天气与剧变 | 判断对方此刻在不在忙、刚歇下来还是在外面变天，避免在深度工作/开会/驾驶时打断 |
| **时空与互动节律** | 当前本地时刻与星期、距上次互动约几小时、过去 7 天此时段（±1h）对方活跃过几天、上次主动发话是否超时未回（0 误报版：发前 30m 无对方消息且发后未回） | 解决“无具体事件但久未联系”时 Gate 忽冷忽热的漂移问题 |
| **防重复抖动轨迹** | 今日已触发唤醒记录列表（最多最近 5 条：时刻、当时放行原因摘要、Psyber 当时开口还是选择了 `[SILENT]`） | 防止同一件事每隔 30 分钟被 Gate 重复放行骚扰 |
| **未了处境** | `core/state.md` 有效条目（过滤过期）、`core/open.md`「未完挂念与想做的事」（注入上限 `800` 字，含 `## 想做的事` 与 `## 未完挂念`）、`core/dates.md` 今明两天重要日子（开启 `perception.ambient.enabled` 时，若今日命中民俗正日/文化节点/假期首日/调休补班或明日命中四类拐点预告，追加 `[公共节日] ...` 与个人日子明确区分）、未读门缝纸条数、用户状态签 `userStatus.moodText`、未消费事件（`privacy.peeked`/`share.opened`） | 让 Gate 同时读懂具体互动语义（面试结束、生病近况、纪念日、公共节日拐点、拆阅回执）与 Psyber 自己的长期计划/挂念 |
| **心境底色** | 最近 1~2 轮对话收尾的极简摘录（2~4 句，每句 ≤ 120 字，经脱敏）、当前门牌便签 | 自然承接情绪余波（C4.3），无需 11 维结转工具 |

#### Gate 判据（`prompts/wake-gate.md`，走 `DecisionClient` `noul` 双边判据）
- **主动联系轨 · `worth_reaching_out`**：
  - `## true`：存在清晰、自然且未在今日重复处理过的时机或缘由（如记挂的具体事项刚过关键时间点、对方刚从忙碌歇下来或到家、今明有重要日子、平时此时段常聊但已久未互动且对方当下空闲/适合轻声问候、或有待处理的门缝纸条/关系事件）。
  - `## false`：对方正深度专注/开会/驾驶/状态签显疲惫勿扰、今日已为同一件事唤醒过（含已选择沉默）、只是刚聊完不久、或纯粹无事找事式的打卡寒暄。
- **独处自处轨 · `worth_solo_action`（已启用，由 `pulse.solitude.enabled` 控制）**：
  - 独立于主动联系额度与冷却；当对方正忙（工作/看书/听歌/写东西）、挂勿扰或门处于非 `open` 态（仍严守睡眠窗、Psyber 自设 `dnd`、活跃对话与观影伴看护栏）时，由 Gate 评估是否存在值得 Psyber 静默推进的独处事项（对照 `core/open.md` 的 `## 想做的事` / `## 未完挂念`、整理 `desk/`、`private/` 或架子/联网查资料）；
  - 放行后走 `solitude` 唤醒模式，**绝不触发离线推送**，也不消耗主动联系额度。
- **超时与无槽位降级**：优先使用显式配置的 `llm.slots.decision`；若未配置或调用超时/报错，自动降级尝试显式配置的轻量摘要模型 `llm.slots.digest` 判断一次（**绝不悄悄回落至昂贵 `chat` 主模型**）；两者均未配置或均失败时记录告警日志，平滑回退至 `circadian.ts` 现有规则判定，绝不阻塞心跳。

### 3.3 第 3 层：交给 Psyber 自主决策

- 仅当 `worth_reaching_out >= pulse.threshold`（默认 `0.65`）且 `pulse.mode === "active"` 时触发 `executeWakeTurn`；
- 传入的 `wakeReason` 严格保持客观事实句式（如 `周期处境巡检：距上次对话约 5 小时；当前余光与近期状态供参考`），严禁替 AI 宣布“我很想对方”；
- 唤醒后结果（`replied` / `silent` / `error`）同步回写调试日志；选 `[SILENT]` 不扣 `dailyWakeBudget` 且不发推送。

---

## 4. 可调参数与调试日志（严守 NG-4）

集中维护于 `<dataDir>/config.json` 的 `pulse` 节点：

| 参数名 | 单位 | 默认值 | 用途与调大 / 调小直观影响 |
| :--- | :--- | :--- | :--- |
| `pulse.mode` | 枚举 | `"off"` | `"off"`（维持原 `circadian`）/ `"shadow"`（影子模式：跑 Gate 记日志但不真唤醒）/ `"active"`（正式接管主动唤醒） |
| `pulse.intervalMin` | 分钟 | `30` | 脉冲巡检间隔（复用或独立于 `heartbeatIntervalMin`）；调小响应更及时，调大更省 Gate 次数 |
| `pulse.minCooldownMin` | 分钟 | `120` | 两次主动唤醒间的最小冷却；调大更克制省额度，调小更积极 |
| `pulse.threshold` | `0..1` | `0.65` | `worth_reaching_out` 放行概率门槛；调高只在时机极佳时才醒，调低增加日常冒泡频率 |
| `pulse.timeoutMs` | 毫秒 | `3000` | 单次 Decision Gate 硬超时；超时自动记录并平滑降级 |
| `pulse.logEnabled` | 布尔 | `true` | 是否追加写入 `<dataDir>/logs/pulse.jsonl`（2MB 自动轮转，完全不进主聊天 UI） |
| `pulse.solitude.enabled` | 布尔 | `false` | 是否开启独处自处脉冲轨（默认关闭以兼容既有实例；开启后经 `# worth_solo_action` 门控唤醒独处） |
| `pulse.solitude.dailyBudget` | 次/天 | `3` | 每日独处唤醒独立额度上限（范围 `0..12`，独立于主动联系额度 `dailyWakeBudget`） |
| `pulse.solitude.minCooldownMin` | 分钟 | `180` | 两次独处唤醒间的最小冷却（范围 `30..1440`） |
| `pulse.solitude.threshold` | `0..1` | `0.60` | `worth_solo_action` 放行门槛 |

### 观测与后续离线调优
- **结构化日志 `<dataDir>/logs/pulse.jsonl`**：每次心跳评估写一行 JSON（`ts`、`mode`、`gatePassed`、`blockReason?`、`scores`、`snapshotSummary`、`outcome?: "replied" | "silent" | "error"`、`userRepliedWithin60m?`）；
- **只读调试接口**：`GET /api/v1/pulse` 返回当前配置、最近 20 条判定记录与统计摘要（仅用于调试，不在 Flutter 主聊天界面展示）；
- **影子验证建议**：上线后先开 `"shadow"` 跑 2–3 天，结合 `perception.jsonl` 与 `pulse.jsonl` 校准 `prompts/wake-gate.md` 判据与 `threshold`，确认无空转和重复抖动后再切 `"active"`。

---

## 5. 可选演进项（按实测反馈决定是否引入）

- **极薄定性心境签（非数值）**：若实测发现仅靠最近对话尾声在跨天重逢时仍不足以承接情绪余波（C4.3），可在整理轮增加一个可选的定性短签 `{ tone, note, updatedAt }`（自动按半衰期自然淡出，绝不做 11 维浮点计算）；
- **社交电量 / 柔刹车**：统计连续高频陪聊时长，在过度消耗时作为客观事实并入 `<pulse_snapshot>`，让 Gate 与 Psyber 自然降低向外打扰冲动或主动挂 `quiet` / `dnd`；
- **离线独处循环（`solitary`）**：待 `browser` 等独居工具到位后开启 `worth_solo_action`，形成「独处探索 → 沉淀新知 → 次日 `ShareCard` 主动分享」的闭环。

---

## 6. 实施切片清单（已完成）

- [x] **Slice 1（底座 + 影子模式）**：`core/config.ts` 新增 `pulse` 配置与 `/settings` 校验；新增 `prompts/wake-gate.md`（含 `noul` 双边判据），同步升级 `prompts/main.md`、`prompts/wake.md` 与 `extensions/schedule.ts` 引导 Psyber 在自设 `triggers[].note` 留存唤醒事由与自留提示；实现 `server/src/mood/pulse.ts`（硬门禁 + `<pulse_snapshot>` 组装 + Decision Gate + 降级 + `pulse.jsonl` 日志）与只读 `GET /api/v1/pulse`；补齐全离线单测 `server/tests/pulse_wake_gate.test.ts`。
- [x] **Slice 2（正式接管与联调）**：`server/src/index.ts` 在 `pulse.mode === "active"` 时以 Pulse Gate 接管 `circadian` 4h 固定 `proactive`，共享全部护栏与 `dailyWakeBudget`，并在回写日志中记录唤醒最终动作；同时将 `triggers` 与闹钟唤醒的 `note` 以「当时留给自己的提示」递交 Psyber。
- [x] **Slice 3（实机校准修复、双轨独处脉冲、临时增量闹钟与 `core/open.md` 升级）**：
  - 新增双轨独处脉冲（`pulse.solitude` 配置 + `prompts/wake-gate.md` `# worth_solo_action` + 独立每日额度与冷却 + 静默无离线推送执行）；
  - `extensions/schedule.ts` & `mood/schedule.ts` 新增轻量增量临时闹钟 `addAlarm: { inMinutes?, at?, note, mode?: "chat" | "solitude" }`，支持 Psyber 随时拉醒自己或预约独处而不覆写既有 `daily`/`dnd`/`triggers`；
  - 复用 `core/open.md` 作为「未完挂念与想做的事」（`## 想做的事` + `## 未完挂念`），Gate 注入上限提至 `800` 字，同步对齐 `prompts/main.md`、`wake.md`、`reflect.md`、`_memory-schema.md` 与 `memory-radar.md`（避免跨周个人计划被误标过时）。
- [x] **Spec 14 联动增强（公共节日拐点 + `habit.*` 相对触发器）**：
  - `<pulse_snapshot>` 复用 `PerceptionHub.renderContextLine()`，开启 `perception.habit.enabled` 且明显偏离作息/互动基线时附一句中性 `节律观察：...`，同时开启 `perception.ambient.enabled` 时在 `upcomingDates` 透传 `[公共节日]` 拐点预告；
  - `schedule.triggers` 接入独立前缀 `habit.stay_up_late`、`habit.unusually_quiet`（48h 跨时区或长时间 `out`/`transit` 自动暂停）与 `habit.first_active`（均零预设），`habit.unusually_quiet` 与 `habit.first_active` 互为对立事件并在用户已活跃时自动判陈旧跳过。
