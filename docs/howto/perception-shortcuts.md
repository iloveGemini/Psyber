# 伴生余光感知与 iPhone 接入指南

> **设计原则**：用户只管「开哪些感知源 + 随时审计/一键清空账本」，系统绝不内置“工作 3 小时催喝水”之类的管家脚本；所有「在什么情况下唤醒自己」的策略（如到家了、连续写代码满 3 小时、刚锁屏、起床了、天气突变），全部由 Psyber 自己写进 `schedule.triggers`。

---

## 一、推荐接入方式（零代码、10 秒配完）

### 1. 电脑桌面忙闲、通话占用与音乐两态（macOS 客户端自动完成）
- 直接在 Psyber App 的 **设置 → 余光感知** 打开总开关，并按需勾选「桌面忙闲与通话占用」「音乐两态」「零隐私环境增强」；
- 即使你的 Psyber 服务端部署在**远程 Linux 云主机或家里 NAS**，打开手里的 macOS 客户端即可自动本地采样并低频上报；
- **默认就地脱敏**：客户端在本地先把前台软件归类为 7 种粗分类（开发 / 会议 / 写作 / 浏览 / 影音 / 聊天 / 其他），默认不向远程服务端发送具体 App 名称。

### 2. 到家 / 离家 / 到公司（iPhone 客户端内置地理围栏，无需快捷指令）
1. 在 iPhone 版 Psyber 的 **设置 → 余光感知** 打开「语义地点」开关；
2. 回到家或到公司时，在下方「手机本地地理围栏」卡片里直接点 **「把此处设为『家』」** 或 **「把此处设为『公司』」**（也支持自定义地点名称）；
3. 首次点击时允许定位权限（建议在系统设置中设为「始终」，这样关闭 App 后进出围栏也能由 iOS 系统底层静默唤醒上报）；
4. **隐私承诺**：经纬度坐标永远只留在你自己的手机本地 `CoreLocation`，发给服务端的永远只有 `"home"` / `"work"` / `"out"` 这类纯语义标签（服务端同时硬拦截任何经纬度字段）。

### 3. 专注模式 / 早晨闹钟起床 / 睡前插电（iOS 16+ 原生 `AppIntent`，10 秒下拉配完）

iOS 系统不允许 App 在后台直接监听系统专注模式、时钟闹钟或插拔充电器，因此这三项通过苹果「快捷指令 → 自动化」触发，但 **Psyber 已内置原生快捷指令动作，完全不需要手动填 URL、Token 或 JSON**：

1. 打开 iPhone **快捷指令** → 底部切到 **自动化** → 右上角 **+**；
2. 选择触发时机（任选你想开启的）：
   - **专注模式**（如「工作」「驾驶」「睡眠」开启时 / 关闭时）；
   - **闹钟** → **停止时**（起床信号，需在 Psyber 设置页开启「生活节律边沿」）；
   - **充电器** → **连接时**（可选：配合时间判断在睡前汇报准备休息）；
3. 勾选 **立即运行**（关闭「运行时通知」更无感）→ 下一步 → **新建空白自动化**；
4. 搜索 **Psyber** → 选择 **「向 Psyber 汇报状态」** → 在下拉框选择对应状态（如 `开启工作专注` / `结束专注模式` / `刚起床（闹钟停）` / `准备休息（睡前插电）`）→ 点 **完成**。

> 原生动作自动复用 Psyber iOS App 里已配对好的服务器地址与 Keychain 令牌（登出 App 时自动清空），后台静默执行、绝不弹开 App 界面。

---

## 二、服务端 `config.json` 可调参数一览

全部开关默认均为 `false`，可通过 App「设置 → 余光感知」直接图形化配置，也可编辑 `<dataDir>/config.json` 的 `perception` 节点：

| 参数 | 单位 | 默认值 | 调大 / 调小直观影响 |
| :--- | :--- | :--- | :--- |
| `perception.enabled` | 布尔 | `false` | 感知总开关；关闭后停止所有采集、拒收外部上报、不向对话注入 `<perception>` |
| `desk.localFallback` | 布尔 | `true` | 无桌面客户端上报时是否允许服务端兜底轮询本机 macOS；远程 Linux 部署可关闭 |
| `desk.pollIntervalSec` | 秒 | `60` | 桌面采样间隔；调小更灵敏，调大更省本机开销 |
| `desk.idleThresholdMin` | 分钟 | `5` | 键鼠无操作多久判为 `idle`；调小更敏感，调大容忍看视频/读长文不动鼠标 |
| `desk.streakGraceMin` | 分钟 | `10` | 连续活跃容错间隔；调大容忍起身倒水不断开连续专注时长计数 |
| `music.includeTrackInfo` | 布尔 | `true` | 开启附带歌名与歌手；关闭后仅保留「正在听音乐 / 停了」 |
| `ambient.region` | 枚举 | `"CN"` | 地区法定节假日与调休补班识别（`"CN"` 或 `"NONE"` 关闭） |
| `ambient.autoSyncTimezone` | 布尔 | `false` | 客户端上报新 IANA 时区时是否自动同步睡眠窗时区 |
| `weather.pollIntervalMin` | 分钟 | `45` | 天气拉取间隔（免 Key Open-Meteo，含日落与 AQI 边沿） |
| `weather.tempSwingThresholdC` | ℃ | `6` | 24 小时温差达到多少度视为「剧烈降温/升温」事件 |

---

## 三、高级备用：手动 HTTP 上报（iOS 15 或自定义脚本 / 睡眠摘要）

如果你在 iOS 15、Android Tasker、或希望用自定义快捷指令汇总昨晚睡眠时长，仍可直接向服务端发送 HTTP 请求：

- **URL**：`<BASE_URL>/api/v1/perception/report`
- **方法**：`POST`
- **请求头**：`Authorization: Bearer <设备Token>`、`Content-Type: application/json`
- **常见 JSON 示例**：
  - 语义地点：`{ "sensor": "place", "value": "home" }`（可选 `work` / `out` / 自定义短标签；**严禁传经纬度**）
  - 手机专注：`{ "sensor": "phone", "value": "work" }`（结束传 `"off"`）
  - 起床/睡前/低电：`{ "sensor": "routine", "value": "woke_up" }`（可选 `bedtime_ready` / `low_battery`）
  - 昨晚睡眠粗档位：`{ "sensor": "routine", "value": "sleep_summary", "hours": 6.5 }`
  - 时区同步：`{ "sensor": "timezone", "value": "Asia/Tokyo" }`
  - 脱敏日程忙闲：`{ "sensor": "calendar_busy", "windows": [{ "startMs": 1795000000000, "endMs": 1795003600000 }] }`（**服务端硬拦截任何标题/地点/参会人字段**）

---

## 四、命令行自检、调试日志与一键擦除账本

```bash
# 1. 模拟上报一次“到家”
curl -X POST http://127.0.0.1:3721/api/v1/perception/report \
  -H "Authorization: Bearer <你的Token>" \
  -H "Content-Type: application/json" \
  -d '{"sensor":"place","value":"home"}'

# 2. 查看透明感知账本（此刻 Psyber 看得到什么 + 最近状态变化）
curl -H "Authorization: Bearer <你的Token>" \
  http://127.0.0.1:3721/api/v1/perception/ledger

# 3. 实时观察后端调试日志（含采样边沿、触发器命中与护栏拦截原因）
tail -f ~/.psyber/default/logs/perception.jsonl

# 4. 一键彻底擦除感知账本（scope 可选 desk/place/phone/weather/music/routine/ambient/presence/calendar_busy/mobile/all）
curl -X DELETE -H "Authorization: Bearer <你的Token>" \
  http://127.0.0.1:3721/api/v1/perception/ledger/all
```
