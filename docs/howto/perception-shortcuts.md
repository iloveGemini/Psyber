# 伴生余光感知与 iPhone 快捷指令接入指南

> **设计原则**：用户只管「开哪些感知源 + 随时审计/一键清空账本」，系统绝不内置“工作 3 小时催喝水”之类的管家脚本；所有「在什么情况下唤醒自己」的策略（如到家了、连续写代码满 3 小时、刚锁屏、天气突变），全部由 Psyber 自己写进 `schedule.triggers`。

---

## 一、开启服务端感知配置

在你的数据目录 `<dataDir>/config.json`（正式实例默认 `~/.psyber/default/config.json`，测试实例 `~/.psyber/test/config.json`）里加入或通过 `PATCH /api/v1/settings` 更新 `perception` 节点（所有开关默认均为 `false`，只有你显式打开的感知源才会生效）：

```json
{
  "perception": {
    "enabled": true,
    "desk": {
      "enabled": true,
      "pollIntervalSec": 60,
      "idleThresholdMin": 5,
      "streakGraceMin": 10
    },
    "place": {
      "enabled": true
    },
    "phone": {
      "enabled": true
    },
    "weather": {
      "enabled": true,
      "city": "Shanghai",
      "pollIntervalMin": 45,
      "tempSwingThresholdC": 6
    },
    "logEnabled": true
  }
}
```

| 参数 | 单位 | 默认值 | 调大 / 调小直观影响 |
| :--- | :--- | :--- | :--- |
| `perception.enabled` | 布尔 | `false` | 感知总开关；关闭后停止所有采集、拒收外部上报、不向对话注入 `<perception>` |
| `desk.pollIntervalSec` | 秒 | `60` | Mac 本机空闲/锁屏/前台应用采样间隔；调小更灵敏，调大更省本机子进程开销 |
| `desk.idleThresholdMin` | 分钟 | `5` | 键鼠无操作多久判为 `idle`；调小更敏感，调大容忍看视频/读长文不动鼠标 |
| `desk.streakGraceMin` | 分钟 | `10` | 连续活跃容错间隔；调大容忍起身倒水/上厕所不断开连续专注时长计数 |
| `weather.city` | 文本 | — | 城市名（如 `"Beijing"`、`"上海"`）；也可直接填粗略 `latitude` / `longitude`（两位小数即可） |
| `weather.pollIntervalMin` | 分钟 | `45` | 天气拉取间隔（使用免 Key Open-Meteo）；调小更快捕捉突降阵雨 |
| `weather.tempSwingThresholdC` | ℃ | `6` | 24 小时温差达到多少度视为「剧烈降温/升温」事件；调小更敏感 |

> **隐私红线**：
> - `desk` 仅读取系统空闲时间、锁屏态和前台应用展示名（通过 `ioreg` 与 `lsappinfo`，不弹辅助功能权限框），**绝不采集窗口标题、网址或输入内容**；
> - `place` **仅接受语义标签**（如 `home` / `work` / `out`），服务端会直接拦截任何经纬度字段（`lat` / `lon` / `latitude` / `longitude`）。

---

## 二、1 分钟配置 iPhone「快捷指令」自动上报

不需要常驻定位 App，利用 iOS 原生 **快捷指令 → 自动化**，仅在跨过地理围栏或切换专注模式的一瞬间发一条 HTTP 请求。

### 准备工作
1. **服务端地址**：手机能访问到你的 Psyber 后端地址，例如局域网 `http://192.168.1.10:3721` 或你的 Tailscale / HTTPS 域名（记作 `<BASE_URL>`）。
2. **Bearer Token**：直接使用你在手机 Psyber App 里已配对设备的 Bearer Token（或专门配对一个名为 `iPhone Shortcuts` 的设备 Token，方便随时单独吊销）。

### 场景 1：到家 / 离开家 / 到公司（`place`）
1. 打开 iPhone **快捷指令** → 底部切到 **自动化** → 右上角 **+**；
2. 选择 **到达**（或 **离开**）→ 选定「家」的位置 → 勾选 **立即运行**（关闭「运行时通知」更无感）→ 下一步 → **新建空白自动化**；
3. 添加操作：**获取 URL 内容**（Get Contents of URL）：
   - **URL**：`<BASE_URL>/api/v1/perception/report`
   - **方法**：`POST`
   - **请求头**：
     - `Authorization`: `Bearer <你的Token>`
     - `Content-Type`: `application/json`
   - **请求体（JSON）**：
     - 到达家时：
       ```json
       { "sensor": "place", "value": "home" }
       ```
     - 离开家时：
       ```json
       { "sensor": "place", "value": "out" }
       ```
     - 到达公司时：
       ```json
       { "sensor": "place", "value": "work" }
       ```
4. 点「完成」即可。以后每次到家/离家/到公司，iPhone 都会自动把语义标签发给 Psyber。

### 场景 2：专注模式开 / 关（`phone`）
1. 在 **自动化** 里点 **+** → 往下滑找到对应的专注模式（如 **工作**、**驾驶**、**睡眠**）；
2. 选择 **开启时** → **立即运行** → 添加 **获取 URL 内容**：
   - URL / 请求头同上；
   - 请求体 JSON：`{ "sensor": "phone", "value": "work" }`（可选值：`work` / `driving` / `sleep` / `personal` / `dnd`）；
3. 再建一条 **关闭时** 的自动化，请求体填：
   ```json
   { "sensor": "phone", "value": "off" }
   ```
   服务端会自动识别这是从 `work` 切回 `off`，发出 `phone.focus_ended` 边沿事件。

---

## 三、一行命令自检、看调试日志与清空账本

```bash
# 1. 模拟上报一次“到家”（确认接口通畅、配置已开启）
curl -X POST http://127.0.0.1:3721/api/v1/perception/report \
  -H "Authorization: Bearer <你的Token>" \
  -H "Content-Type: application/json" \
  -d '{"sensor":"place","value":"home"}'

# 2. 查看透明感知账本（此刻 Psyber 看得到什么 + 最近状态变化，支持 ?limit=N）
curl -H "Authorization: Bearer <你的Token>" \
  http://127.0.0.1:3721/api/v1/perception/ledger

# 3. 实时观察后端调试日志（含每次采样边沿、触发器命中与护栏拦截原因）
tail -f ~/.psyber/default/logs/perception.jsonl

# 4. 一键彻底擦除感知账本（scope 可选 desk / place / phone / weather / mobile / all）
curl -X DELETE -H "Authorization: Bearer <你的Token>" \
  http://127.0.0.1:3721/api/v1/perception/ledger/all
```
