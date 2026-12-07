# iOS 免费个人签名无线自动续签指南

> **适用场景**：没有购买 \$99/年 Apple Developer 付费账号，使用免费个人 Apple ID 编译安装 Psyber 到 iPhone（系统限制描述文件 **7 天过期**），希望家里的常驻 Mac 自动在后台重新签名并无线覆盖安装。

---

## 工作原理（为什么不会丢数据）

1. **周期检查**：macOS 后台定时任务（`launchd`）每 **4 小时** 检查一次本地状态文件（`~/.psyber/ios-resign/state.json`）；距离上次成功未满 **5 天** 时直接秒跳过，几乎不占用 CPU。
2. **先探测再编译**：满 5 天后，先用 Xcode 自带的 `xcrun devicectl` 探测你的 iPhone 是否在同局域网在线（或插着 USB）。如果人刚好在外面没连家里 Wi-Fi，脚本**不会空耗编译**，也不推进计时，等下次回家连上 Wi-Fi 后的下一次巡检自动补签。
3. **续签并无线覆盖安装**：设备在线时，调用 `xcodebuild -allowProvisioningUpdates` 向 Apple 拉取新的 7 天描述文件并编译 `Release` 包（可脱离电脑随时在手机独立启动），再用 `devicectl` 无线覆盖安装到 iPhone。
4. **数据零丢失**：只要 Bundle ID 与签名团队不变，覆盖安装会完整保留 Keychain 配对令牌、服务端地址和本地地理围栏配置。

---

## 一、一次性准备工作（只需做一次）

1. **在 Mac 的 Xcode 登录 Apple ID**：打开 Xcode → **Settings → Accounts**，确认你的免费个人 Apple ID 处于已登录状态。
2. **首次用数据线配对无线调试**：
   - 用数据线把 iPhone 连到 Mac，手机上点击 **「信任此电脑」**；
   - 在 iPhone 的 **设置 → 隐私与安全性 → 开发者模式** 开启开发者模式（按提示重启一次）；
   - 打开 Mac 的 Xcode → 顶部菜单 **Window → Devices and Simulators**，选中你的 iPhone，勾选 **Connect via network**（通过网络连接）；
   - 先拔掉数据线，在终端运行一次下方命令，确认无线状态下能看到你的手机：
     ```bash
     ./app/scripts/ios_resign.sh --list-devices
     ```
3. **（可选）多设备或自定义参数配置**：
   如果家里只有一台已配对的 iPhone，**可以跳过此步**（脚本会自动识别）。如果有多台 iOS 设备或想修改续签天数，复制模板创建本地配置（已在 `.gitignore` 中忽略，不会提交进仓库）：
   ```bash
   cp app/scripts/ios_resign.env.example app/scripts/ios_resign.env
   ```

---

## 二、开启后台自动续签（2 条命令）

先拔掉线手动试跑一次，确认无线编译和安装链路畅通：

```bash
# 1. 手动执行一次续签与无线安装（首次编译约 1–2 分钟，后续增量编译通常只需十几秒）
./app/scripts/ios_resign.sh --force

# 2. 安装并启用 macOS 后台定时任务（每 4 小时检查，满 5 天且手机在线时自动续签）
./app/scripts/ios_resign_schedule.sh install
```

> 装好之后，续签成功或即将到期连不上手机时，macOS 右上角会自动弹出桌面通知提醒。

---

## 三、日常常用命令

```bash
# 查看定时任务状态、上次续签时间与新证书到期时间
./app/scripts/ios_resign_schedule.sh status

# 查看最近 60 行运行日志
./app/scripts/ios_resign_schedule.sh logs

# 随时手动立即重签并推一版最新代码到手机
./app/scripts/ios_resign_schedule.sh run-now

# 停用并彻底移除后台定时任务
./app/scripts/ios_resign_schedule.sh uninstall
```

---

## 四、可调参数一览（`app/scripts/ios_resign.env`）

| 参数 | 单位 | 默认值 | 调大 / 调小的直观影响 |
| :--- | :--- | :--- | :--- |
| `IOS_DEVICE_ID` | 字符串 | 空（自动选唯一设备） | 填写 `identifier` / `UDID` / 设备名，多台设备时避免选错手机 |
| `IOS_DEVELOPMENT_TEAM` | 字符串 | 空（沿用 Xcode 工程） | 无需改工程文件即可临时指定个人 Team ID |
| `IOS_BUILD_MODE` | 枚举 | `release` | 必须用 `release` 或 `profile` 才能脱离电脑直接点击图标启动；`debug` 无法离线打开 |
| `IOS_RESIGN_INTERVAL_DAYS` | 天 | `5` | 调小（如 `4`）更稳妥但更频繁触发安装；调大（如 `6`）留给手机离家时的缓冲更短 |
| `IOS_WARN_AFTER_DAYS` | 天 | `6` | 超过几天一直未连上手机时开始发桌面提醒，建议比 `7` 天少至少 1 天 |
| `IOS_CHECK_INTERVAL_SEC` | 秒 | `14400`（4 小时） | 调小可在回家连上 Wi-Fi 后更快补签；未到期时跳过几乎零开销 |
| `IOS_NOTIFY_ON_SUCCESS` | 布尔 | `true` | 成功无线重装后是否弹出 macOS 系统通知 |
| `IOS_NOTIFY_ON_FAILURE` | 布尔 | `true` | 编译签名报错或超期未连上手机时是否弹出 macOS 系统通知 |

---

## 五、常见报错与排查

- **提示 `xcodebuild 编译或签名失败`**：
  最常见原因是 Xcode 里 Apple ID 登录会话过久失效了，打开 Xcode → **Settings → Accounts** 重新输入密码和双重认证，再跑一次 `./app/scripts/ios_resign_schedule.sh run-now`。
- **提示 `最多 3 个 App` / `App ID 上限`**：
  苹果免费个人账号同一台手机最多同时安装 **3 个** 免费自签 App（且每 7 天最多注册 10 个新 App ID）。如果同时还装了其他自签软件占满名额，先删掉不用的自签 App。
- **一直提示 `设备当前不在线或不在同一 Wi-Fi`**：
  确认 Mac 和 iPhone 在同一局域网（且没有开启隔离客户端的访客 Wi-Fi / VPN 全局代理阻断局域网）；若仍连不上，插一次数据线执行 `./app/scripts/ios_resign.sh --force` 即可恢复无线隧道。
