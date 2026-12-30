# Chrome 逛网页接入指南（huashu-chrome MCP）

> **设计原则**：让 Psyber 偶尔帮你逛逛需要登录态的日常网页（如资讯、社区、剧评、书单），**绝不做批量爬虫，也不碰网银、支付与主力浏览器隐私**。Psyber 已在默认配置中预置好 `huashu-chrome`（默认关闭、零进程开销），并支持**按需自动拉起隔离 Chrome、空闲 3 分钟自动关闭**——平时桌面无需常驻额外浏览器窗口。

---

## 一、工作原理：按需拉起，用完自动关

开启 `huashu-chrome` 后，Psyber 对浏览器的生命周期遵循以下规则：

1. **平时零窗口**：启动 Psyber 或开启开关时，不会提前弹出 Chrome 窗口；
2. **用时自动拉起**：只有当你真正让 Psyber 逛网页、调用到 `mcp.huashu-chrome.*` 工具时，Psyber 才会拉起一个独立的隔离 Chrome 实例（默认数据目录 `~/.psyber/default/chrome-profile`，即 `<dataDir>/chrome-profile`）；
3. **空闲自动关闭**：工具调用全部结束后，若超过 **3 分钟**（`180000 ms`）没有新的浏览器调用，Psyber 会优雅关闭自己拉起的这个隔离窗口；在设置页关闭开关或停止服务时也会立即关闭；
4. **绝不误关你的窗口**：
   - 隔离 Chrome 是独立进程，**绝不会影响你的主力 Chrome**；
   - 如果你当时为了登录新网站，自己手动打开了这个隔离目录的 Chrome，Psyber 会检测到它已运行并直接复用，**不会代你自动关闭**。

---

## 二、一次性前置准备（约 2 分钟）

只需做一次，之后把隔离 Chrome 关掉即可，平时由 Psyber 按需拉起。

### 1. 安装 `huashu-chrome` CLI
本机需要 Node.js（npm），在终端执行：

```bash
npm install -g huashu-chrome
```

安装完成后确认命令可用：

```bash
which huashu-chrome
huashu-chrome doctor
```

> 项目仓库：[alchaincyf/huashu-chrome](https://github.com/alchaincyf/huashu-chrome)（MIT 协议）

### 2. 安装独立浏览器（macOS 强烈推荐）并初始化隔离 Profile
macOS 程序坞（Dock）按 Bundle ID 合并窗口：如果 Psyber 和你的主力窗口共用同一个 `Google Chrome.app`，Psyber 拉起隔离窗口后点程序坞图标会切到隔离窗口、打不开主力 Chrome。建议装一份独立的 **Google Chrome Beta**（Bundle ID 独立、带 `BETA` 角标、与正式版 100% 兼容）：

```bash
brew install --cask google-chrome@beta
```

> Psyber 在 macOS 上会自动优先探测 `Google Chrome Beta` → `Canary` → `Chromium` → 正式版 `Google Chrome`。

装好后，在终端运行一次以下命令打开 Psyber 专用的隔离浏览器目录（将 `default` 换成你的实例名，如 `my-instance`）：

```bash
"/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta" \
  --user-data-dir="$HOME/.psyber/default/chrome-profile" \
  --no-first-run --no-default-browser-check
```

> 如果还没装 Chrome Beta，也可以先临时把路径换成 `Google Chrome.app/Contents/MacOS/Google Chrome`；若主力 Chrome 已被隔离窗口占用，执行 `open -n -a "Google Chrome"` 即可强制新开主力窗口。

在这个新弹出的浏览器窗口里完成两件事：
1. 安装 **[huashu-chrome 扩展](https://chromewebstore.google.com/detail/huashu-chrome/foiljmaplphdfimfcnfdpekhdnfbgfbf)**（**不要在主力 Chrome 安装该扩展**）；
2. 登录你想让 Psyber 帮忙逛的日常内容站点（如豆瓣、小红书、B 站、知乎等）。**不要**在这个隔离目录里登录网银、支付、邮箱、密码管理器或公司后台，也不要同步主力 Google 账号的密码库。

全部登好后，**直接关闭这个 Chrome 窗口即可**。登录态和扩展都会保存在 `chrome-profile` 里，下次 Psyber 按需拉起时会自动带着它们。

---

## 三、在 Psyber 里一键开启

1. 打开 Psyber 客户端，进入 **设置 → MCP 扩展**；
2. 找到预置的 **`huashu-chrome`** 条目，打开右侧**总开关**即可热加载生效（无需重启服务端）：
   - **新实例或从未保存过 `mcpServers` 的老实例**：列表里会自动出现一条默认关闭的 `huashu-chrome`；
   - **此前已自定义过 `mcpServers` 的老实例**：点击下方 **「从预设添加」→「Chrome 逛网页 (huashu-chrome)」** 一键导入。
3. 平时不需要逛网页时，也可以随时关掉总开关：Psyber 会立即优雅结束子进程并关闭托管的隔离窗口，同时保留全部配置与过滤规则。

---

## 四、默认安全边界与工具分级

Psyber 预置的 `huashu-chrome` 配置采用了「只读放行 + 轻交互审批 + 高危屏蔽」三层护栏：

| 分级 | 生效策略 | 包含工具 | 说明 |
| :--- | :--- | :--- | :--- |
| 只读浏览 | 自动放行（`autoAllowTools`） | `tabs`、`navigate`、`snapshot`、`read_text`、`query`、`scroll`、`wait`、`learnings` | 看标签页、打开链接、读正文、翻页与截图，日常逛网页无需反复点确认 |
| 轻量交互 | 每次弹窗确认（`trustLevel: "confirm"`） | `click`、`type`、`select`、`key`、`ask` | 点击、输入或遇到验证码/扫码交回人工处理前，均需你点确认 |
| 高危 / 爬虫类 | 默认屏蔽（`excludeTools`） | `eval`、`fetch`、`download`、`upload`、`fill`、`act`、`network` | 禁止执行任意 JS、发起批量请求、上传下载文件或自动填表提交 |

- 如果想临时停用某个具体工具，可在 **设置 → MCP 扩展** 展开 `huashu-chrome` 下的单工具子开关；
- 如需调整隔离 Chrome 行为，可在 `<dataDir>/config.json` 中对应 `huashu-chrome` 条目的 `companionChrome` 字段微调：

```json
"companionChrome": {
  "enabled": true,
  "headless": false,
  "idleCloseMs": 180000,
  "startupWaitMs": 2500
}
```

  - `headless`：可选，默认 `false`（普通窗口模式）。设为 `true` 时使用 `--headless=new` 无头模式拉起隔离 Chrome——适合专门给 Psyber 用、常在 macOS 锁屏/熄屏下自主逛网页的场景（无弹窗打扰，且锁屏下 `screenshot` 仍可正常出图；注意 UA 会带 `HeadlessChrome`，若极少数站点因此弹验证可随时改回 `false`）；
  - `idleCloseMs`：空闲多少毫秒后自动关闭（默认 `180000` 即 3 分钟，范围 10 秒 ~ 1 小时，填 `0` 表示拉起后不自动关闭）；若开启 `headless: true`，建议保留 `180000`，方便平时手动开窗口登录新网站时不会撞上后台进程锁目录；
  - `startupWaitMs`：冷拉起后等待扩展连上桥接的缓冲毫秒数（默认 `2500`，锁屏或冷启动较慢可调至 `5000`）；
  - `userDataDir`：可选，自定义隔离 Profile 目录（默认 `<dataDir>/chrome-profile`）；
  - `executablePath`：可选，自定义 Chrome 可执行文件路径（默认自动探测本机 Chrome / Chromium）；
  - `enabled: false`：关闭自动拉起，改为完全由你手动开关 Chrome。
- 若遇到桥排队超时，建议将该条目的 `timeoutMs` 设为 `45000`（高于 `huashu-chrome` 桥的 32–40 秒排队等待上限）。

---

## 五、常见问题排查

### 1. 打开开关后状态显示 `degraded` / 找不到 `huashu-chrome`
- 先在终端执行 `which huashu-chrome` 确认已全局安装；
- 如果 Psyber 服务端是通过 `launchd`、systemd 或 GUI 启动的，后台进程的 `PATH` 可能不包含 npm 全局 `bin` 目录（如 `~/.nvm/...` 或 `/opt/homebrew/bin`）。此时可将 `<dataDir>/config.json` 里该条目的 `command` 改为 `which huashu-chrome` 返回的**绝对路径**（例如 `/opt/homebrew/bin/huashu-chrome`），再点重连。

### 2. 首次冷启动时提示扩展未连接
- Psyber 刚拉起隔离 Chrome 时默认会等待约 2.5 秒让扩展连上桥接，并在遇到瞬态未连接时自动短重试一次；
- 若你的机器冷启动 Chrome 较慢，可把 `companionChrome.startupWaitMs` 适当调大（例如 `4000`）；
- 若仍提示未连接，先用第二节的命令手动打开隔离 Chrome，确认工具栏里的 `huashu-chrome` 扩展已启用，并在终端运行 `huashu-chrome doctor` 排查。

### 3. 以后想给隔离 Chrome 新登录一个网站怎么办？
再次运行第二节的那条终端命令打开隔离 Chrome，登录完直接关窗即可；下次 Psyber 自动拉起时就会拥有新的登录态。

### 4. 想重置回默认配置
在 **设置 → MCP 扩展** 删除现有 `huashu-chrome` 条目，再点 **「从预设添加」→「Chrome 逛网页 (huashu-chrome)」** 即可恢复完整默认配置（含只读策略与自动拉起/空闲关闭）。
