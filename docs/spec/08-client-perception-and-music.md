# Spec 08 · 客户端感知下沉、iOS 边界分工与双轨听歌规程（Client Perception & Music）

> **状态**：现行活契约（Slice 1–3 & 5 已落地；Slice 4 `EventKit` 日程忙闲暂缓）
> **版本**：v0.2（2026-12-17，同步实机校准修复：桌面分类扩展与 `appName` 透出、天气双语地名回退重试、等价时区防抖，以及 `presence` 端内活动 `reading`/`listening`/`writing` 全链路埋点）
> **地位**：Ring 2 伴生感知演进与双轨听歌执行规程，直接承接 [Spec 03 §6.2/§6.3](03-boundaries-expression-activities.md) 与 [Spec 07 §4.3 唱片角](07-activity-hub.md)。
> **上游契约**：[`CAPABILITIES.md`](../CAPABILITIES.md)（C3.3, C5.1–C5.2, C6.1, NG-1, NG-4, NG-6）· [`ARCHITECTURE.md`](../ARCHITECTURE.md) §1–§2 · [`API.md`](../API.md) §2.6 · [`06-pulse-and-wake-gate.md`](06-pulse-and-wake-gate.md)
> **负责模块**：`server/src/perception/`、`server/src/mood/schedule.ts`、`app/lib/core/perception/`、`app/macos/Runner/`、`app/ios/Runner/`、`app/lib/features/music/`

---

## 1. 为什么做这件事（远程部署痛点与架构分工）

现有余光感知（Spec 03 §6.2）中，`desk` 采样器默认跑在服务端本机（`server/src/perception/desk_mac.ts` 调 macOS `ioreg`/`lsappinfo`）。一旦部署者把 `server/` 放到**远程云主机（Linux）、家里 NAS 或闲置主机**，而日常交互都在手里的笔记本和手机客户端上进行，就会出现两个问题：
1. **桌面感知失效或抓错机器**：Linux 服务端静默返回 `null`；闲置 Mac 主机抓到的是服务器状态而非用户当前电脑；
2. **移动端配置门槛高**：目前连「到家/离家/到公司」都要手动在 iOS 快捷指令里拼 URL、Bearer Token 和 JSON 请求体，普通用户很难用起来。

因此确立三条核心架构决议：
1. **服务端永远只做「汇聚大脑（PerceptionHub）」**：负责统一接收入口、边沿去噪、连续时长状态机、透明感知账本（`perception_events`）、`<perception>` 单行防抖注入与触发器评估，继续严守「窗不跑生活」。
2. **贴身采集全部下沉到用户真实使用的客户端，且「客户端就地脱敏」**：
   - 桌面客户端负责采集本机忙闲/锁屏/前台类别、外部音乐两态与通话占用态；
   - 移动端客户端原生承接所有 iOS 系统允许后台托管的能力（地理围栏、时区、在场感、本地脱敏日程忙闲），只把 iOS 明确锁死的 2–3 项拨给快捷指令，并用原生 **`AppIntent`** 把快捷指令配置压缩到“选一下下拉框，3 秒完成”；
   - **就地脱敏红线（NG-6）**：地理围栏坐标、日历标题/地点/参会人、可选具体 App 名、原始音频流均在用户设备本地消化，**绝不离开用户设备发送给远程服务端**。
3. **听歌按「余光感知 × 内置一起听」双轨解耦**：
   - **轨道 A（桌面端外部 App 余光）**：不改变用户日常听歌习惯，零摩擦读取系统媒体中心两态边沿（开始放/换歌/停了，暂停不刷屏）；
   - **轨道 B（全端内置迷你唱片胶囊 + 可插拔音源）**：一套 Flutter 播放器跑通 iOS / macOS / Android / Windows，补齐 iOS 无法读第三方音乐 App 的短板并解锁“一起听 / 同步歌词 / Psyber 主动点歌”；网易云等第三方在线源作为独立可选音源插槽挂入，绝不硬耦合进主内核。

---

## 2. 感知架构拓扑与同机防重仲裁

```text
┌──────────────────────────── 用户真实使用的设备 ────────────────────────────┐
│  macOS / Windows 桌面客户端            iOS / Android 移动客户端             │
│  · psyber/perception 原生通道          · CoreLocation 语义地理围栏 (本地算) │
│  · 空闲/锁屏/7分类(可选剥离App名)       · 自动 IANA 时区漂移同步             │
│  · 外部音乐两态 + 麦/摄像头通话占用     · App 前后台在场感 (presence)       │
│  · 内置迷你唱片胶囊                     · EventKit 本地脱敏忙闲时段          │
│                                        · 原生 AppIntent（给快捷指令调用）    │
│                                        · 内置迷你唱片胶囊                   │
└──────────────────────────┬───────────────────────────┬─────────────────────┘
                           │  HTTPS + Bearer Token     │
                           ▼                           ▼
                POST /api/v1/perception/report（仅传脱敏语义与边沿）
                                       │
┌──────────────────────────────────────▼─────────────────────────────────────┐
│                 常驻服务端 server/src/perception/hub.ts                    │
│  · 同机防重仲裁：近期收到客户端 desk 上报 → 自动跳过本机 sampleMacDesk     │
│  · 服务端零隐私环境源：Open-Meteo（天气剧变 + AQI + 日出日落）+ 节假日/调休  │
│  · 透明感知账本 perception_events（只写不擦，用户按域一键彻底清空）          │
│  · 客观边沿事件 → schedule.triggers & Spec 06 Pulse Wake Gate              │
└────────────────────────────────────────────────────────────────────────────┘
```

### 同机防重与多设备仲裁规则（`desk`）
- **场景 1（远程部署）**：服务端在 Linux / 远端主机上，本机采样自然返回 `null`，由桌面客户端 100% 喂入 `desk` 状态；
- **场景 2（服务端与客户端在同一台 Mac）**：`PerceptionHub` 记录最近一次来自 `source === "client"` 的 `desk` 上报时间 `lastClientDeskAt`。只要 `now - lastClientDeskAt <= max(180_000, pollIntervalSec * 3000)`，服务端本机定时器 `pollDesk()` 自动跳过，避免同一台机器双采打架；客户端关闭退出超过宽限期后，若 `desk.localFallback` 为 `true` 再平滑回落到本机兜底采样；
- **多台电脑**：上报体支持可选 `deviceId`（短标识）与 `devicePlatform`（`macos` / `windows` / `ios` / `android`），账本来源标注为 `client:<platform>`，以最新活跃设备为准。

---

## 3. 低隐私风险感知域扩展设计

所有新增感知域严格沿用现有 `config.json -> perception` 治理铁律：**默认全部 `false`（关闭即不采不存不注入）、零管家预设规则、透明账本可审计可按域擦除**。

### 3.1 感知域总览

| 感知域 | 采集端 | 传给服务端的数据（严守就地脱敏） | 产出的客观边沿事件 | 典型体验价值 |
| :--- | :--- | :--- | :--- | :--- |
| **`desk`**（已有增强） | 桌面客户端（优先）/ 服务端本机兜底 | `locked`、`idleSec`、`category`（扩展后的 7 粗分类，覆盖飞书/AI 编程工具/常见读写与影音应用）、可选 `appName`（上报后透入 `<perception>` 与脉冲快照，消除 `other` 盲区）、可选 `inCall: boolean`（麦/摄像头占用态） | 已有 4 类 + `desk.call_started` / `desk.call_ended` | 远程部署可用；麦/摄像头占用比 App 名猜开会准得多，绝不打断语音/会议 |
| **`place`**（已有升级） | **iOS App 内置地理围栏** / 快捷指令 | 仅语义标签 `home` / `work` / `out` / 自定义短标签（**硬拦截 GPS 经纬度**） | `place.entered` / `place.left` | 杀进程也能唤醒上报，坐标永不离机，扔掉繁琐的定位快捷指令 |
| **`phone`**（已有） | iOS 快捷指令（经原生 `AppIntent`） | 专注态 `work` / `driving` / `sleep` / `personal` / `dnd` / `off` | `phone.focus_started` / `phone.focus_ended` | 10 秒下拉配完，绝不在开车/工作专注时冒失打扰 |
| **`music`**（新增） | 桌面外部 App 余光 / 全端内置唱片胶囊 | 两态 `playing` / `stopped` + 可选 `title` / `artist` / `source`（暂停不刷屏） | `music.started` / `music.stopped`（切歌仅更新快照不刷屏，除非间隔 >30m） | 像同屋听见你在放歌，零隐私侵入的自然话题与回忆引子 |
| **`routine`**（新增） | iOS 快捷指令（`AppIntent`）/ 客户端 | 极简生活节律事件：`woke_up`（闹钟停/起床）、`bedtime_ready`（深夜插电准备睡）、`low_battery`（外出低电量 <15% 边沿）、`sleep_summary`（可选昨晚睡眠粗档位 `short`/`normal`/`long` + 约几小时） | `routine.woke_up` / `routine.bedtime_ready` / `routine.low_battery` | 极轻的起床/入睡呼吸感，比瞎猜作息准百倍，零原始生理流 |
| **`ambient`**（新增 · 零用户隐私） | 服务端 + 客户端时区同步 | 客户端仅报 IANA 时区名变化（全年等价偏移防抖，如 `Asia/Shanghai` ↔ `Asia/Taipei` 不误报，跨夏令时地区保留判定）；服务端 Open-Meteo 支持双语/分隔地名回退与瞬态错误重试，补齐**日落时刻**与 **AQI 显著恶化**，叠加**节假日三表**（2025–2027 法定节假日与调休表、2025–2030 民俗农历正日表、跨年 `MM-DD` 公历文化节点表）、`<dataDir>/calendar_overrides.json`（支持 `YYYY-MM-DD` 与 `MM-DD` 增删/关闭/改回普通工作日及单条容错校验）及四类明日拐点预告 | `ambient.timezone_changed` / `weather.changed`（含 `aqi_bad`） | 出差跨时区睡眠窗自动对表；调休周六不乱祝“周末愉快”；连休天数区分与明日收假/放假/重要节点自然有感；雾霾/沙尘天有感 |
| **`presence`**（增强） | 全端客户端前后台生命周期 + 端内阅读/听歌/书写埋点 | `active` / `background` + `platform`（`ios`/`macos`/`windows`/`android`）+ 可选 `activity`（`reading` / `listening` / `writing`）与 `activityDetail`（≤ 48 字，如书名、曲名、「白噪音」、「书桌」/「抽屉」） | 仅更新快照（不刷账本、不设触发器）；切后台或传 `null` 自动清理，空前台心跳保留当前活动；`listening` 与 `music` 播放态自动去重 | 让 Psyber 知道你在端内看书、听歌还是写东西，即使桌面 `desk` 聚焦 Psyber 也能透出端内活动，便于结合独处脉冲或自然搭话 |
| **`calendar_busy`**（新增 · 进阶） | iOS / macOS 客户端 `EventKit` | **客户端本地剥光标题/地点/参会人**，仅上传当日纯时间块 `[{ startMs, endMs }]` 或忙闲边沿 `busy` / `free` | `calendar.busy_started` / `calendar.busy_ended` | 知道你 14:00–16:00 有事、四点刚腾出空，但完全不知道你去见了谁 |

> **防刷屏与新鲜度窗口（`<perception>` 单行注入）**：
> - `desk`：15 分钟过期；活跃对话且前台为 Psyber 自身时抑制自引用；`inCall === true` 时显示 `正在通话/会议中`；
> - `music`：仅在 `playing` 且 2 小时内有效时展示，停止后保留 15 分钟余温即自动淡出；
> - `routine`：`woke_up` 当日保留 6 小时，`bedtime_ready` 保留 3 小时，`low_battery` 保留 2 小时；
> - `calendar_busy`：仅在「当前忙碌中（至 HH:mm）」或「刚结束忙碌 30 分钟内」或「30 分钟内有忙碌段」时显示一句话，绝不倾倒整天日程表；
> - `ambient`：节假日三表与本地覆盖（连休区分第 N/M 天与最后一天、组合民俗正日与公历文化节点避免连续刷同一句，并按需附四类 `明日：...` 拐点预告：调休补班 / 收假上班 / 假期开始 / 重要民俗正日或核心文化节点；公历文化节点不改变工作日/休息日判定）、日落后/跨时区变化仅简洁带过。

---

## 4. iOS 端能力边界与 `AppIntent` 零门槛设计

严格按 iOS 系统后台保活机制与权限边界切分，绝不做耗电保活黑魔法：

### 4.1 直接内置进 Flutter iOS App（开关一开就用）

| 能力 | iOS 原生框架 | 权限与签名说明 |
| :--- | :--- | :--- |
| **语义地理围栏（`place`）** | `CoreLocation` (`CLCircularRegion` Region Monitoring) | 需「始终允许位置」；系统底层托管，App 被杀也能唤醒上报；**支持免费个人签名**；经纬度仅存于手机本地 `UserDefaults`/Keychain，绝不上报 |
| **时区自动同步** | `TimeZone.current.identifier` | 零权限弹窗；每次切前台及围栏唤醒时顺手检测变化并上报 |
| **多端在场感（`presence`）** | Flutter `AppLifecycleState` | 零权限弹窗 |
| **本地脱敏日程忙闲（`calendar_busy`）** | `EventKit` (`EKEventStore`) | 需日历只读权限（iOS 17+ 仅需读取）；客户端本地清空标题/备注/地点/参会人，只取起止时间戳合并重叠段后上报 |
| **内置音乐播放器** | `AVAudioSession` + `just_audio` / `audio_service` | 支持后台播放与锁屏控制，支持免费个人签名 |
| **昨晚睡眠粗时长（可选）** | `HealthKit`（仅读睡眠聚合总时长） | ⚠️ 需付费 Apple Developer 账号（\$99/年）开启 HealthKit Capability；免费自签用户继续用下方 `AppIntent` 一键从快捷指令传粗档位即可 |

### 4.2 必须拨给 iOS 快捷指令的能力（仅 2–3 项）

iOS 系统明确不开放第三方 App 后台监听 API，因此保留给快捷指令自动化：
1. **系统专注模式开 / 关**（工作 / 驾驶 / 睡眠 / 勿扰）；
2. **早晨闹钟停止时**（触发 `routine: woke_up`）；
3. **深夜插上充电器**（触发 `routine: bedtime_ready`）或免费自签场景下早晨汇总昨晚睡眠时长。

### 4.3 原生 `AppIntent`（「向 Psyber 汇报状态」· 消灭手写 HTTP 请求）

在 `app/ios/Runner/` 下新增 Swift `AppIntents`（iOS 16+ 原生支持），让用户彻底告别手动填 URL、Header 和 JSON：
- **凭据共享**：Flutter 配对成功后，将当前活跃档案的 `baseUrl` 与 `token` 同步写入 iOS 共享存储（同 App 内 `UserDefaults` / Keychain 即可，因 `AppIntent` 运行在主 App 进程中，甚至无需额外配置付费 App Group 就能直接读取！）；
- **暴露给快捷指令的原生动作**：`ReportPsyberStatusIntent`（中文名：**向 Psyber 汇报状态**）：
  - 下拉选项（`AppEnum`）：`进入工作专注` / `进入驾驶专注` / `进入睡眠专注` / `进入勿扰` / `结束专注` / `刚起床` / `准备休息` / `自定义状态`；
  - 执行逻辑：直接复用已配对 `baseUrl` + `Bearer Token` 发起 `POST /api/v1/perception/report`，超时 5s 静默返回，无需打开 App 界面；
- **用户配置耗时**：在 iPhone 快捷指令自动化里只需「选触发条件 → 搜 `Psyber` 点汇报状态 → 下拉选状态 → 完成」，约 10 秒零代码完成。

---

## 5. 双轨听歌方案（外部 App 余光 × 全端内置迷你唱片胶囊）

衔接 [Spec 07 §4.3 唱片角](07-activity-hub.md#L131-L140)，将听歌拆成职责清晰的两层，保证手机与电脑体验统一、开源主仓零第三方版权风控耦合：

### 5.1 轨道 A：桌面端外部 App 音乐余光（极轻、零侵入）
- **采集端**：
  - **macOS**：桌面端原生 `psyber/perception` 通道通过系统媒体接口（AppleScript 查询运行中的 Music / Spotify / 网易云音乐，或系统 Now Playing 信息）按 15–30s 轮询（仅在相关 App 运行时触发，零权限骚扰）；
  - **Windows**（后续）：通过 WinRT `GlobalSystemMediaTransportControlsSessionManager`（SMTC）零权限读取系统正在播放曲目；
- **两态防抖**：仅在「`stopped → playing`」「曲目切换」或「`playing → stopped`（连续停止 ≥ 2 分钟，防切歌/暂停瞬间抖动）」时通过 `POST /api/v1/perception/report`（`sensor: "music"`）上报；
- **隐私挡位**：设置项 `perception.music.includeTrackInfo`（默认 `true`）允许用户切换「报歌名与歌手」或极简挡「仅报正在听音乐 / 停了」。

### 5.2 轨道 B：全端内置迷你唱片胶囊 + 可插拔音源（`MusicSourceProvider`）
- **客户端体验（iOS / macOS 原生零三方依赖）**：
  - 聊天页可自由拖拽吸附边缘的**迷你悬浮唱片胶囊**（折叠态为转动的极简唱片图标 + 暂停/切歌/红心轻按钮 + 单行实时歌词；展开为暖纸**唱片抽屉**，包含封面、同步 LRC 滚动歌词、本地曲库、白噪音切换、网易云扫码登录、我的歌单、每日推荐、私人 FM 与搜歌）；
  - 播放底层采用原生 `psyber/music` 通道（iOS / macOS 共用系统 `AVPlayer` + `AVAudioEngine` 程序合成雨声/微风/咖啡馆白噪音 + `MPNowPlayingInfoCenter` 锁屏封面与后台控播），零额外第三方插件依赖；
  - 严格遵守**开窗不自动外放**：打开 App 仅恢复歌名/歌词元信息，只有用户点击播放或 Psyber 在线实时调 `music_play`（`emitter: "agent"`）时才响起。
- **服务端与音源可插拔边界（绝不把第三方非官方 API 硬编码进核心）**：
  - 服务端新增统一音乐会话与音源适配抽象 `MusicSourceProvider`（位于 `server/src/extensions/music/`）：
    ```ts
    export interface MusicTrack {
      id: string;              // local:<hash> | netease:<id>
      source: string;          // "local" | "netease"
      title: string;
      artist: string;
      album?: string;
      durationSec?: number;
      coverUrl?: string;
      streamUrl?: string;      // 本地 Range 流或解析后的 HTTPS 音频地址
      lrcText?: string;        // 可选同步 LRC 歌词
    }

    export interface MusicSourceProvider {
      readonly slug: string;
      readonly label: string;
      isAvailable(): Promise<boolean>;
      search(query: string, limit?: number): Promise<MusicTrack[]>;
      listPlaylists?(): Promise<MusicPlaylistSummary[]>;
      getPlaylistTracks?(playlistId: string, limit?: number): Promise<MusicTrack[]>;
      resolveTrack(trackId: string): Promise<MusicTrack | null>;
    }
    ```
  - **内置默认音源（开箱即用、零外部风险）**：
    1. `local`：读取 `<dataDir>/library/music/` 本地音频（MP3/FLAC/M4A/WAV + 同名 `.lrc`）并提供支持 `Range` 拖拽的鉴权流 `GET /api/v1/music/local/:id/stream`；
    2. `noise`：客户端原生 `AVAudioEngine` 实时合成雨声（`rain`）/ 微风（`breeze`）/ 咖啡馆（`coffee`）三种氛围白噪音（零音频包体积、零网络依赖）；
  - **可选外部音源插件（网易云音乐适配）**：
    - 在 `server/src/extensions/music/netease_provider.ts` 按需封装 `@neteasecloudmusicapienhanced/api`（可通过 `config.json` `music.neteaseEnabled` 关闭，默认允许用户按需扫码启用）；
    - Cookie 强制存于 `0600` 权限的 `<dataDir>/credentials.json`（`neteaseCookie`），绝不进 `config.json`、日志或 SSE；
    - 协议与主播放器和 UI **100% 解耦**：客户端只认统一的 `/api/v1/music/*` 接口（`GET/POST /state`、`GET /search`、`GET /parse`、`GET /local/:id/stream`、`GET /playlists`、`GET/POST /playlists/:id/tracks`、`GET /recommend`、`GET /fm`、`POST /fm/trash`、`GET /intelligence`、`GET/POST /like` 及网易云扫码鉴权 `GET /auth/status`、`POST /auth/qr`、`GET /auth/qr/check`、`POST /auth/logout`）、SSE `music.updated` 与 `MusicTrack` 结构。
  - **与 Psyber 互动（Tier 3 工具 + 3 句歌词窗，零破坏 Prompt Cache）**：
    - Tier 3 注册 `music_search`、`music_play`、`music_listen`、`music_playlist`、`music_comments`（仅在检索结果白名单内放行 ID，防止编造曲目；其中 `music_listen` 由服务端直接拉取 `standard` 128kbps MP3 或本地轻量转码音频并落盘 `media/` 留 `media:<hash>`，支持听完整首歌，也支持传入 `recent_sec`（5..60s）按唱片角当前实时播放进度回溯刚刚播过的片段，或传入 `start_sec` + `duration_sec` 精准听指定段落并附对应歌词；整首听完同步在音乐架子为 `resident` 自动记一条听过，片段回溯不重复刷计次）；
    - 播放中在 Dynamic Tail 注入极薄 `<music>` 摘要（含曲名/白噪音模式与**前一句 / 当前句 / 下一句** 3 句实时歌词窗）；
    - 播放状态切换自动联动 `PerceptionHub`（若开启 `perception.music.enabled`），无需客户端再重复上报内置播放状态。

---

## 6. 契约变更汇总（配置、接口与触发器）

### 6.1 `config.json -> perception` 增量可调参数

在既有 `enabled` / `desk` / `place` / `phone` / `weather` / `logEnabled` 基础上向后兼容扩展（全部默认 `false`）：

| 参数路径 | 单位 | 默认值 | 用途与调大 / 调小直观影响 |
| :--- | :--- | :--- | :--- |
| `perception.desk.localFallback` | 布尔 | `true` | 是否允许服务端在本机无客户端上报时兜底轮询 macOS 桌面；远程部署或纯客户端采集时可关闭 |
| `perception.music.enabled` | 布尔 | `false` | 开启音乐两态感知（外部 App 余光与内置播放器同步） |
| `perception.music.includeTrackInfo` | 布尔 | `true` | 为 `true` 时在快照与上下文中包含歌名/歌手；关闭后仅保留「正在听音乐 / 停了」 |
| `perception.routine.enabled` | 布尔 | `false` | 开启起床、准备休息、外出低电与睡眠粗档位等生活节律边沿 |
| `perception.ambient.enabled` | 布尔 | `false` | 开启零隐私环境增强（客户端时区自动同步、法定节假日/调休识别、天气 AQI 与日落时刻） |
| `perception.ambient.region` | 枚举 | `"CN"` | 法定节假日与调休规则地区代码（首批内置 `"CN"`，支持 `"NONE"` 关闭） |
| `perception.presence.enabled` | 布尔 | `false` | 开启多端在场感（记录最近活跃设备平台与前后台状态，不刷账本） |
| `perception.calendarBusy.enabled` | 布尔 | `false` | 开启客户端本地脱敏日程忙闲时段感知（服务端硬拒任何包含 `title`/`summary`/`attendees`/`location` 的字段） |

> 客户端本地隐私偏好（仅存于客户端本地存储，不进服务端配置）：
> - `clientDeskSendAppName`（默认 `false`）：桌面端默认在本地把前台应用归类为 7 粗分类再上报，不向远程服务器发送具体 App 名称；用户可按需开启。

### 6.2 `POST /api/v1/perception/report` 扩展载荷

保持 100% 向后兼容旧 `place` / `phone` / `desk` 载荷，增量支持：
- `desk` 新增可选字段：`inCall?: boolean`、`deviceId?: string`、`devicePlatform?: string`；
- `music`：`{ "sensor": "music", "value": "playing" | "stopped", "title"?: string, "artist"?: string, "source"?: string }`；
- `routine`：`{ "sensor": "routine", "value": "woke_up" | "bedtime_ready" | "low_battery" | "sleep_summary", "label"?: string, "hours"?: number, "quality"?: "short" | "normal" | "long", "batteryPct"?: number }`；
- `timezone`：`{ "sensor": "timezone", "value": "Asia/Tokyo" }`（校验合法 IANA 时区名，并可按配置同步或记录漂移）；
- `presence`：`{ "sensor": "presence", "value": "active" | "background", "platform"?: "ios" | "macos" | "windows" | "android", "deviceId"?: string, "activity"?: "reading" | "listening" | "writing" | null, "activityDetail"?: string | null }`（非法 `activity` 返 `400 INVALID_VALUE`；`activityDetail` 折叠空白并截断至 48 字；前台心跳省略 `activity` 键时保留当前端内活动，切后台或显式传 `null` 时清理）；
- `calendar_busy`：`{ "sensor": "calendar_busy", "windows": [{ "startMs": number, "endMs": number }] }`（**服务端硬拦截**任何包含 `title` / `summary` / `description` / `location` / `attendees` 的敏感键名，返回 `400 CALENDAR_DETAIL_NOT_ALLOWED`）。

### 6.3 `schedule.triggers` 新增客观边沿事件（零管家预设）

在 `server/src/mood/schedule.ts` 的 `RESIDENT_TRIGGER_EVENTS` 中追加：
- `desk.call_started` / `desk.call_ended`
- `music.started` / `music.stopped`
- `routine.woke_up` / `routine.bedtime_ready` / `routine.low_battery`
- `ambient.timezone_changed`
- `calendar.busy_started` / `calendar.busy_ended`
- `habit.stay_up_late` / `habit.unusually_quiet` / `habit.first_active`（由 Spec 14 Slice 4 纯时间戳统计基线驱动，需 `perception.enabled && perception.habit.enabled`）

透明感知账本 `GET /api/v1/perception/ledger` 同步返回 `habitProfile` 摘要（工作日/休息日样本天数、置信度、常规起止与高频时段，Flutter 感知账本页展示「作息与互动节律（统计推算）」卡片并支持「重算」与「一键清除」）；`DELETE /api/v1/perception/ledger/:scope` 同步支持新作用域 `music` / `routine` / `ambient` / `presence` / `calendar_busy` / `habit`（`habit` 与 `all` 同时清空 `task_cursors` 中的画像缓存、重置触发冷却并记录 `perception:habit_cleared_at` 水位，防止开启状态下历史时间戳被立刻重算回来）；`POST /api/v1/perception/ledger/habit/recompute` 清除该水位并按当前算法从历史时间戳立即重算（保留当日触发冷却）。

---

## 7. 分阶段实施切片（可独立验证、逐步合入）

严格按「先打通远程部署与零摩擦底座 → 再补全端听歌」顺序切片：

- [x] **Slice 1 · 服务端汇聚中心升级（`server/`）**：
  - `core/config.ts` & `api/admin_routes.ts` 扩展 `perception` 配置与校验；
  - `perception/hub.ts` 落地：① 客户端 `desk` 优先级仲裁（防同机双采）+ `inCall` 通话态；② 新增 `music` / `routine` / `timezone` / `presence` / `calendar_busy` 上报与敏感字段硬拦截；③ 天气顺带拉取 Open-Meteo AQI 与日落时刻；④ 内置极简 `ambient` 法定节假日/调休模块；⑤ 更新 `<perception>` 防抖单行渲染与透明账本分域擦除；
  - `mood/schedule.ts` 扩展触发器事件枚举；
  - 补齐 `server/tests/perception_triggers.test.ts` 全离线回归用例并通过 `bun run typecheck && bun test`。
- [x] **Slice 2 · macOS 桌面端本地感知采样器（`app/`）**：
  - `app/macos/Runner/MainFlutterWindow.swift` 新增 `psyber/perception` MethodChannel（零权限弹窗采 `idleSec`/`locked`/`appName`，系统音乐两态读取与麦克风/摄像头占用检测）；
  - `app/lib/core/perception/perception_reporter.dart` 实现周期低频采集、本地 7 粗分类脱敏（默认不发具体 App 名）、变化防抖上报与设置页开关/账本 UI 同步。
- [x] **Slice 3 · iOS 内置语义地理围栏 + 时区/在场感 + 原生 `AppIntent`（`app/`）**：
  - `app/ios/Runner/` 新增 `CoreLocation` 围栏管理桥接与本地坐标持久化（仅在手机本地存圆心半径，上报只发 `home`/`work`/`out`）；
  - 新增 Swift `ReportPsyberStatusIntent`（iOS 16+ `AppIntent`）暴露「向 Psyber 汇报状态」给系统快捷指令；
  - 客户端接入自动时区检测、前后台 `presence` 上报、设置页「地点围栏管理」UI，并更新 [`docs/howto/perception-shortcuts.md`](../howto/perception-shortcuts.md)；
  - 2026-12-17 实机校准与端内活动补齐：扩展 `desk_mac.ts` 分类规则并透出已上报的 `appName`；补齐 `weather.ts` 双语/分隔地名解析回退与 5xx/429 重试；新增 `ambient.ts` 全年等价时区防抖（`areTimeZonesEquivalent`）；打通 `presence` 端内活动（`reading` 阅读页书名 / `listening` 唱片角曲名或白噪音 / `writing` 书桌与抽屉编辑态）及 `<perception>` 去重渲染。
- [ ] **Slice 4 · 客户端本地脱敏日程忙闲（`app/`）**：
  - iOS / macOS 接入 `EventKit` 只读查询，在本地剥离全部标题/参会人并合并当日忙闲区间后低频同步给服务端。
- [x] **Slice 5 · 全端内置迷你唱片胶囊 + 可插拔音源接口（`server/` + `app/`）**：
  - 服务端落地 `extensions/music/`（`MusicSourceProvider`、`LocalMusicProvider`、可选 `NeteaseMusicProvider` + 网易云 Cookie 仅存 `0600` `credentials.json`、`/api/v1/music/*` 含 HTTP `206` Range 本地流、SSE `music.updated` 与 Tier 3 `music_search`/`music_play`/`music_playlist`/`music_comments` 防幻觉校验）；
  - 客户端落地零第三方音频插件方案：`app/ios/` + `app/macos/` 原生 `psyber/music` 通道（`AVPlayer` + `AVAudioEngine` 合成雨声/微风/咖啡馆白噪音 + `MPNowPlayingInfoCenter`/`MPRemoteCommandCenter`）、`MusicController`（LRC 同步、启动禁自播、SSE `emitter` 防回环）、可拖拽迷你唱片胶囊 `MusicMiniCapsule` 与信纸风展开抽屉（搜歌/本地曲库/歌单/日推/私人 FM/心动模式/红心/网易云扫码登录）。
