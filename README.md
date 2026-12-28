<p align="center">
  <img src="docs/assets/readme-banner.jpeg" alt="Psyber — cyber + psyche" width="100%" />
</p>

# Psyber

> **cyber + psyche** — 一个开源、本地优先、全栈可用的数字生命与长期陪伴系统。
>
> **早期快速迭代提示**：Psyber 目前仍处于快速迭代期，记忆目录结构、卡片格式与数据库 Schema 可能会随架构演进引入不兼容变更（Breaking Changes），现阶段不承诺旧版本数据的向后兼容迁移；生产使用前建议做好备份。

Psyber 从「最终需要一个具备哪些能力的 AI Agent」出发反向推导架构，将**常驻单进程后端**、**面向互动生长的代码库式记忆系统**、**分层工具与具身表达通道**以及**跨端 Flutter 客户端**收敛在同一个 Monorepo 中：

- **窗不跑生活（纯 C/S 架构）**：后端单进程常驻（Bun + SQLite + Hono + `@earendil-works/pi-ai` Direct Engine），Flutter 客户端覆盖 macOS / iOS / Android / Windows / Web。
- **代码库式活记忆 + 100% 第一人称主权**：磁盘 Markdown 仓是记忆卡片唯一真相（Git 留痕）；AI 用原生 5 文件工具（`glob`/`grep`/`read`/`write`/`edit`）自主读写，无第三方后台编译器代笔。
- **记忆服务于互动，而非通用知识库**：职责单一的分层目录（`core/` 常驻认知、`gists/` 日/周/月/年四层时间梗概、`reflections/` 日/周/月/年心路与溯源反思、`episodes/` 纯净情景切片、`threads/` 自由组织长线、`lessons/` 按场景触发经验、`entities/` 实体档案、`favorite/` 逐字原话收藏、`sensitive/` 高敏隔离区），支持冷热（`warmth`）与有效性（`status`）双维解耦、长卡 Markdown 分块检索、`[[短标题]]` 1 跳双链召回，并由 AI 基于 `covered_until` 与共享预算水位自主滚动梗概。
- **具身表达、主体边界与三层工具治理**：用可调用的震动/光温/微动效与内联 `[sticker:id]` 贴纸作为 AI 的身体语言出口；用「一扇可开可关的门 + 拆封必留痕的上锁抽屉」代替无意义的多房间布景；用 `tool_search` + `tool_call` 在不破坏 Prompt Cache 的前提下挂载 `bash`、本机书桌 `fs_*`、网页读取 `web_fetch`、历史回查、观影伴看 `cinema`、影视共享「架子」`hub.*`、内置听歌 `music_*` 与外部 MCP。
- **伴生余光感知、周期脉冲唤醒与双轨听歌**：桌面端与 iOS 客户端就地脱敏上报忙闲/锁屏/通话占用/音乐两态/语义地理围栏与原生快捷指令 `AppIntent`，所有感知受透明账本审计与一键擦除；支持 Psyber 自设条件触发器 `schedule.triggers` 与 30 分钟周期脉冲两层门控（`off / shadow / active`）；内置可拖拽迷你唱片胶囊，支持本地曲库、原生白噪音与可选网易云音源。
- **动态 OAuth + BYOK + Vertex AI 路由与零重启热切换**：原生支持 `openai`、`anthropic`、`google`、Google Vertex AI（Express Key + ADC）、`openrouter` 与 `openai-compat`（兼容 DeepSeek / Ollama / LocalAI / 自建网关），支持官方白名单 OAuth 一键登录（`openai`、`openrouter`）、主备降级链与运行期动态切换模型槽位（含 `chat`、`memory_task`、`digest`、`decision`、`embedding`、`image_gen` 等）。
- **内置真实召回评测闭环**：日常纯净陪伴，随时可开启轻量「本轮召回标注」，在真实互动中积累黄金召回数据集。

---

## 快速开始

### 1. 环境准备

- [Bun](https://bun.sh/)（>= 1.2）
- [Flutter SDK](https://docs.flutter.dev/get-started/install)（>= 3.24）

### 2. 启动常驻服务端

进入 `server/` 目录，安装依赖并启动：

```bash
cd server
bun install

# 试跑或测试推荐使用隔离目录（PSYBER_DATA_DIR=~/.psyber/test）
PSYBER_DATA_DIR=~/.psyber/test bun run start
```

- **首次配对**：控制台会自动输出一组 8 位 Crockford Base32 一次性配对码（如 `K7M9-P2XQ`，5 分钟有效）。
- **配对新设备 / 随时补发配对码**：
  - **交互式控制台**：服务端运行期间，在控制台直接输入 `p` 或 `pair` 并按回车，即可现场签发新配对码；
  - **命令行启动选项**：执行 `bun run pair`（或 `bun run start --pair`），强制生成新配对码。

### 3. 启动 Flutter 客户端

进入 `app/` 目录：

```bash
cd app
flutter pub get

# 启动 macOS 原生桌面端
flutter run -d macos

# 或启动到其他平台（Chrome / 模拟器 / 真机）
# flutter run -d chrome
```

1. **绑定配对**：在配对界面输入后端地址（默认 `http://localhost:3721`）与终端打印的一次性配对码；
2. **初生引导（Genesis）**：按向导设置作息习惯、用户称呼/代词与首选模型凭证（BYOK），保存后即刻开启首段陪伴；
3. **日常互动**：支持消息对话、门缝纸条输入切换、发图上传待发预览条、贴纸面板展开与具身表达渲染。

### 4. 历史对话导入与搬家（Replay / MCP）

仓库支持两种历史搬家方式（完整图文步骤与常用 AI 指令模板见 **[`docs/howto/memory-migration.md`](docs/howto/memory-migration.md)**）：
- **方式一（内置脚本全自动）**：通过 [`server/scripts/replay.ts`](server/scripts/replay.ts) 将标准 JSONL（或旧 Psyche `.db`）按逻辑作息日导入并调用配置的 `memory_task` 模型自动整理；
- **方式二（订阅制客户端 + MCP `memory_replay` 零按量费用）**：先用 `--import-only --all` 零成本导入原文，再开启 `bun run mcp -- enable --mode read_write --replay` 连接 Claude Code / Cursor / Gemini 桌面端等分步整理与断点续跑。

**标准 JSONL 导入格式**（每行一条 JSON，必填 `at` / `role` / `text`，其余可选）：

```jsonl
{"at":"2026-10-11T23:34:00+08:00","role":"user","text":"睡前聊到我睡着，你负责找话题"}
{"at":"2026-10-11T23:34:25+08:00","role":"assistant","text":"好呀，先讲个海獭睡觉的冷知识。"}
{"id":"m-3","at":"2026-10-12T00:18:10+08:00","role":"user","text":"你看这张照片","session":"s1","attachments":["./media/cat.jpg"]}
```

| 字段 | 必填 | 说明 |
| :--- | :--- | :--- |
| `at` | 是 | ISO 8601 时间字符串（推荐带时区）或 Unix 毫秒时间戳 |
| `role` | 是 | `"user"` 或 `"assistant"` |
| `text` | 是 | 消息正文（带图片时可为空字符串） |
| `id` | 否 | 源消息唯一 ID，用于幂等去重（省略则自动生成） |
| `session` | 否 | 源会话标识（省略按天归组） |
| `attachments` | 否 | 图片文件路径数组（相对 JSONL 所在目录或绝对路径，自动入库去重） |
| `source` | 否 | 源平台标记（如 `"chatgpt"` / `"claude"`，默认 `"jsonl"`） |

**导入与回放命令**：

```bash
cd server

# 1. 查看源件活跃日统计与当前回放进度
bun run replay -- --source /path/to/import.jsonl --data-dir ~/.psyber/test --status

# 2. 初始化目标目录（写入初始 core/self.md、core/user.md 及注册表，保留已有模型配置与密钥）
bun run replay -- --source /path/to/import.jsonl --data-dir ~/.psyber/test \
  --user-name 小夏 --user-pronoun 她 --init

# 3. 零成本干跑 2 天验证全链路（不调用真实模型）
bun run replay -- --source /path/to/import.jsonl --data-dir ~/.psyber/test --mock --days 2

# 4. 使用真实 memory_task 模型按天推进（支持 --days N / --until YYYY-MM-DD / --all）
bun run replay -- --source /path/to/import.jsonl --data-dir ~/.psyber/test --days 1

# 5. 调整提示词或代码后重置测试库（保留 config.json 与 credentials.json）
bun run replay -- --source /path/to/import.jsonl --data-dir ~/.psyber/test --reset
```

> 安全保护：脚本禁止指向正式目录 `~/.psyber/default`，并会自动记录断点（`replay_state.json`）；任一天整理失败会自动回滚磁盘且不推进游标，直接重跑即可原地续跑。

---

## 项目结构

```text
Psyber/
├── server/               # 常驻单进程后端（Bun + TypeScript ESM + SQLite + Hono）
│   ├── src/
│   │   ├── core/         # 时钟、配置、数据目录、SQLite 迁移、脱敏与 VACUUM INTO 备份
│   │   ├── store/        # 只追加事件表 events、消息版本与 event_fts
│   │   ├── memory/       # 5 记忆工具、Markdown 扫描、FTS5/向量索引、淡出/雷达与双轨召回
│   │   ├── tools/        # 三层工具注册中心、安全守卫与审批状态机
│   │   ├── expression/   # 具身表达工具 express 与贴纸包管理
│   │   ├── llm/          # 官方 OAuth + 动态 BYOK 路由、模型目录与多槽位客户端
│   │   ├── engine/       # Direct Engine 三明治上下文、SSE 推流、整理/反思/梗概/搬家任务
│   │   ├── mood/         # 作息心跳、自主日程/触发器与周期脉冲唤醒门控 (pulse.ts)
│   │   ├── notifications/# 离线通知 Hub（桌面通知、Webhook、Bark、ntfy）
│   │   ├── perception/   # 伴生余光感知汇聚中心（客户端仲裁、气象/节假日）与透明账本
│   │   ├── extensions/   # Tier 2/3 工具与扩展（cinema 观影、hub 影视架子、music 可插拔音源、外部 MCP、bash 等）
│   │   └── api/          # Hono REST + SSE 路由、鉴权、配对/媒体/架子/音乐/设置与对外记忆 MCP 服务
│   ├── scripts/          # 搬家回放、对外 MCP 开关/stdio 桥、雷达干跑、评测与脱敏体检脚本
│   └── tests/            # 离线自动化测试用例
├── app/                  # 跨端 Flutter 客户端（原生 SDK + phosphoricons_flutter）
│   ├── lib/
│   │   ├── core/         # 数据模型、主备网络通信、本地感知采样、语音/翻译桥与状态控制器
│   │   ├── expression/   # 具身表达渲染器（光温遮罩、触觉与微动效）
│   │   ├── features/     # 配对页、创世引导、聊天时间线、伴看活动卡、「架子」影视页、迷你唱片胶囊与设置面板
│   │   └── shared/       # 温暖柔和的主题系统与通用组件
│   ├── scripts/          # iOS 免费个人签名无线自动续签与 launchd 定时脚本
│   └── test/             # 离线 Widget 与状态单元测试
├── prompts/              # Psyber 第一人称提示词原稿
├── stickers/             # 内置静态表情贴纸包（32 张 PNG + manifest.json）
├── memory_template/      # 新实例记忆模板（core/self.md、core/user.md）
├── docs/                 # 系统架构、能力总纲、记忆模型与执行契约
│   ├── howto/            # 用户使用与接入指南（历史搬家、快捷指令感知、iOS 自动续签、Chrome 逛网页 MCP、OpenList 影院片库）
│   └── spec/             # 详细工程执行规程（Spec 01–11）
└── STATE.md              # 进展追踪与开发交接
```

---

## 质量验证

遵循契约先行与可验证原则，前后端均包含完整的离线测试套件：

```bash
# 后端测试与类型检查（57 个测试文件，310 项测试）
cd server
bun test
bun run typecheck

# 客户端测试与静态代码分析（119 项测试）
cd app
flutter analyze
flutter test
```

---

## 文档阅读顺序（从 0 号能力总纲读起）

0. [`docs/CAPABILITIES.md`](docs/CAPABILITIES.md) — **北极星总纲**：6 大能力支柱、7 条明确不做（Non-Goals）与 Ring 0/1/2 牵连面分层
1. [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 单仓拓扑、Direct Engine + `pi-ai`、三层工具治理、审批流、具身表达与扩展槽位
2. [`docs/MEMORY.md`](docs/MEMORY.md) — 活目录 Markdown 卡片仓、任务制写入、双轨召回与真实评测闭环
3. [`docs/API.md`](docs/API.md) — 面向 Flutter 的精简 REST + SSE 接口契约
4. [`docs/ROADMAP.md`](docs/ROADMAP.md) — 当前规划阶段（P0 → P1 执行规程）与后续 Ring 0/1/2 分期路线
5. [`docs/howto/memory-migration.md`](docs/howto/memory-migration.md) — 面向用户的历史记忆搬家指南（`replay` 脚本与对外 MCP `memory_replay` 双方案）
6. [`docs/howto/ios-auto-resign.md`](docs/howto/ios-auto-resign.md) — iOS 免费个人签名 7 天无线自动续签与 `launchd` 定时配置指南
7. [`docs/howto/chrome-browsing-mcp.md`](docs/howto/chrome-browsing-mcp.md) — Chrome 逛网页 MCP（`huashu-chrome`）Profile 隔离、只读边界与开启指南
8. [`docs/howto/openlist-cinema.md`](docs/howto/openlist-cinema.md) — OpenList 只读影院片库接入指南（macOS 推荐配合 IINA 播放器一键唤起与外挂字幕挂载）
9. [`STATE.md`](STATE.md) — 当前进度与交接备忘
