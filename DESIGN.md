# Psyber Design System (`DESIGN.md`)

> **cyber + psyche** — 本地优先的数字生命与长期陪伴系统。
> 本文件定义 Psyber 跨端客户端（Flutter：macOS / iOS / Android / Web）的视觉语言、色阶、排版与组件规范，与 [`AGENTS.md`](AGENTS.md)（怎么写代码）互补，供开发者与 AI Agent 在调整 UI 时保持审美统一。

---

## 1. Visual Theme & Atmosphere（视觉气质与哲学）

- **核心意象 · 静室信笺（Quiet Study & Letterpress）**：克制、温暖、可长期注视的私密生活空间。不是高对比极客仪表盘，也不是花哨的游戏化社交软件（严禁好感度数值、荧光霓虹或廉价演出装饰）。
- **灵感融合**：
  - **Claude / Anthropic**：暖象牙纸底、高清晰暖墨字阶、无边框燕麦胶囊、克制留白与编辑感阅读流；
  - **Oura**：大地色与暖奶油纸的生命节律感，状态表达温和有呼吸感；
  - **Notion**：书桌 / 抽屉等书写与归档界面的暖极简层级与宽屏 Master-Detail 安静过渡；
  - **Linear**：暗色模式表面抬升精度、1px 细线边框、`/` 命令浮层与键盘焦点态细节。
- **材质分层铁律（「纸做内容底，玻璃做浮层器皿」）**：
  - **内容承载面**（聊天正文、书桌便签、抽屉手账/私藏匣、火漆时间胶囊、架子详情）：严格保持纸质底面（暖纸日夜双态 `PsyberPalette`，门缝纸条与紧急卡保留 `PaperGrainOverlay` 纸纹质感），零大面积毛玻璃，保证长阅读安静耐看与滚动流畅。
  - **悬浮与控件器皿**（顶部浮栏、`MusicMiniCapsule`、`/` 命令浮层、空间二级切换胶囊、未来记忆星图浮控条）：使用 `PsyberGlassSurface` 轻玻璃（`blurSigma: 16–20`、高透明主题底色、0.85px 微高光描边与轻投影），仅限小面积悬浮件。

---

## 2. Color Palette & Roles（暖纸日夜双态与语义角色）

所有颜色必须通过 `context.colors`（`PsyberColors`）读取，禁止在业务页面硬编码黑白或高饱和色。

### 2.1 默认日间 · 暖纸白（`warmPaper`）
| Semantic Role | Hex | Functional Role |
| :--- | :--- | :--- |
| `mineralCanvas` | `#F9F9F7` | 主画布暖纸底色 |
| `letterSurface` | `#FFFFFF` | 卡片、输入台、弹窗等纯白信笺面 |
| `celadonWash` | `#F1F1ED` | 次级抬升面、代码块顶栏、轻量胶囊底 |
| `slipPaper` | `#FAF6EE` | 门缝纸条、便签纸暖黄底 |
| `codeSurface` | `#F4F3EE` | 代码块正文与行内代码底色 |
| `inkDeep` | `#222220` | 主正文与标题暖墨色（高可读、不刺眼） |
| `inkQuiet` | `#686762` | 次级文案、引用块、副标题、图标（确保 AA 对比度） |
| `inkFaint` | `#9A9891` | 时间戳、占位提示、禁用态 |
| `hairline` | `#E5E5DF` | 1px 细分割线与容器边框 |
| `hairlineWarm` | `#E5DFD5` | 便签/门缝纸条暖边框 |
| `accent` / `onAccent` | `#3C3C38` / `#FFFFFF` | 暖石墨主强调色（发送键、主按钮、选中态） |
| `userBubble` / `userText` | `#EFEEE8` / `#222220` | 无边框暖燕麦色用户消息气泡 |
| `statusSuccess` | `#55755D` | 仅作在线微点 / 复制成功反馈，绝不铺大按钮 |
| `thresholdAmber` | `#B87503` | 仅留给门关着阈值、门缝纸条与待处理提醒 |
| `dangerInk` | `#C27A51` | 暖陶红警示 / 紧急直达 / 删除确认 |

### 2.2 默认夜间 · 曜夜暖黑（`obsidianNight`）
| Semantic Role | Hex | Functional Role |
| :--- | :--- | :--- |
| `mineralCanvas` | `#1F1F1D` | 曜夜暖黑主画布（拒绝纯 `#000000` 死黑） |
| `letterSurface` | `#292927` | 暗调升面卡片与输入台 |
| `celadonWash` | `#343431` | 次级抬升面与选中项 |
| `codeSurface` | `#242421` | 暗色代码块正文区 |
| `inkDeep` | `#F1F1ED` | 纸白主正文 |
| `inkQuiet` | `#A6A69F` | 次级文字与副标题 |
| `inkFaint` | `#74746E` | 时间戳与占位符 |
| `hairline` | `#3E3E3A` | 暗色细线分割 |
| `accent` / `onAccent` | `#DEDED7` / `#262624` | 暖象牙白主强调 |
| `userBubble` / `userText` | `#2E2E2B` / `#F1F1ED` | 无边框暗暖灰用户气泡 |

---

## 3. Typography Rules（排版层级与混排规则）

- **字族搭配**：
  - **正文无衬线**：系统默认无衬线（macOS/iOS PingFang SC + SF Pro），清晰耐读；
  - **编辑衬线（`PsyberTheme.editorialSerif`）**：`Songti SC`, `Noto Serif CJK SC`, `STSong`, `Georgia`, `serif`——用于门缝纸条、紧急直达、告别信，以及长回复中的 `H1 / H2` 章节标题；
  - **等宽字族（`PsyberTheme.monoStyle`）**：`SF Mono`, `Menlo`, `Consolas`, `monospace`——用于代码块、行内代码、`/` 指令名；
  - **数字对齐**：所有时间戳、语音时长、百分比水位（`42%`）、版本号（`1 / 2`）统一启用 `FontFeature.tabularFigures()`。
- **字号与行高阶梯**：
  | Role | Size | Line Height | Weight | Notes |
  | :--- | :--- | :--- | :--- | :--- |
  | 消息 `H1` | `19.5px` | `1.38` | `w600` | 编辑衬线，`letterSpacing: -0.2`，上距 `20px` / 下距 `8px` |
  | 消息 `H2` | `18px` | `1.40` | `w600` | 编辑衬线，`letterSpacing: -0.15`，上距 `20px` / 下距 `8px` |
  | 消息 `H3` | `16.5px` | `1.44` | `w600` | 上距 `16px` / 下距 `6px` |
  | AI 正文 | `15.5px` | `1.72` | `w400` | 段落间距 `14px`，阅读列最大宽度 `680px` |
  | 用户气泡正文 | `15px` | `1.62` | `w400` | 略紧凑于 AI 叙事正文 |
  | 引用块 | `15px` | `1.68` | `w400` | 左侧 `2.5px` 暖线 + 极淡底色，上下距 `14px` |
  | 代码块正文 | `13px` | `1.54` | `w400` | 顶栏 `celadonWash` 与正文 `codeSurface` 分层，带复制成功反馈 |
  | 次级元信息 / 时间戳 | `11.5–12px` | `1.4` | `w400–w500` | `tabularFigures`，使用 `inkQuiet` / `inkFaint` |

---

## 4. Component Stylings（核心组件规范）

### 4.1 聊天时间线（Chat Timeline）
- **居中阅读列**：最大宽度 `680px`（`PsyberTheme.readingMaxWidth`），桌面端不横跨全屏。
- **用户气泡**：
  - 采用 **无边框暖燕麦/暗暖灰胶囊**（圆角 `16px`，内边距 `horizontal: 16, vertical: 11`），不加 1px 硬描边；
  - 门缝纸条保留真纸卡片隐喻（`3px` 纸角 + 微倾角 + 纸纹 + 胶带）。
- **AI 回复**：无气泡框，直接印在暖纸画布上（letter-on-paper），最大化呼吸感。
- **对话节奏与轮次间距**：
  - 桌面端悬停操作栏保持轻量紧凑（高度 `22px`），不破坏上下节奏；
  - 「用户发问 → AI 回复」同轮次衔接略紧，新一轮「AI 回复结束 → 用户再次开口」自动留出更明显的轮次呼吸感。
- **时间分隔线**：统一使用 `tabularFigures`，保持干净居中的细字标注。

### 4.2 自适应输入台（`AdaptiveComposer`）
- **桌面端**：双层圆角信笺卡（圆角 `18px`），静止态 `1px hairline` 边框；**聚焦态 150ms 平滑过渡至 `accentBorder` + 双层柔和暖阴影**（近景收边 + 远景柔散），呈现轻浮在纸面上的器皿感。
- **移动端**：未聚焦空态收拢为单行玻璃胶囊（圆角 `26px`），聚焦或有草稿时平滑展开为双层卡片（圆角 `20px`）。
- **斜杠命令面板（`SlashCommandMenu`）**：浮于输入台上方 `8px`，使用 `PsyberGlassSurface`（圆角 `16px`），当前选中项以柔和 `celadonWash` 高亮。

### 4.3 侧边栏、顶部浮栏与空间壳（`RoomShell` / `LeftArchiveSidebar` / `LeftArchiveDrawer`）
- **跨端同构导航**：桌面端（`>= 920px`）左侧 `248px` 常驻可折叠空间栏（`⌘\`）；移动端（`< 920px`）采用**左侧滑出抽屉**（支持左边缘右滑与左上角按钮呼出），对话页不放底栏以释放完整阅读与输入空间。
- **移动端「找 TA / 独处」分区**：
  - **找 TA（对话页）**：底部完全留给 `AdaptiveComposer`，顶部为垂直透明渐隐遮罩 + 中央玻璃门态胶囊；
  - **独处（书桌 / 抽屉 / 星图 / 架子）**：底部居中浮起轻玻璃切换胶囊（`书桌 / 抽屉 / 星图 / 架子`，软键盘弹起时自动隐藏，列表预留底部避让高度，星图页自动切深色玻璃态），顶部保持干净（左抽屉 + 居中衬线页名 + 右活动，星图页不加标题以维持全屏沉浸）。
- **侧边栏视觉**：5 个平级两字入口（`对话` + 极淡细线 + `书桌 / 抽屉 / 星图 / 架子`，不加多余分组小字）；导航选中态采用无边框柔和暖底（`accentSoft`，圆角 `10px`），与聊天页无边框燕麦胶囊呼应；顶部双人状态卡保持轻盈呼吸感；移动端抽屉底部内联三态外观切换（跟随系统 / 暖纸白 / 曜夜暖黑），一键生效不跳弹窗。

### 4.4 书桌与抽屉（`DeskPage` / `DrawerPage`）
- **共享与私密气质区分**：侧边栏统一两字（`书桌` / `抽屉`）；独立桌面页内用编辑衬线标题（`20px`）与空间布局/空态自然区分边界，不再堆砌解释性副标题；嵌入式或移动端顶栏已承接页名，页内仅保留分段切换与主操作按钮，避免双层标题与多余文案占屏。
- **书桌共享文件夹树**：`DeskPage` 顶部保留「桌边置顶便利贴」，主体统一整合为「共享文件树」，将普通 `.md` 纸页与非 Markdown 原文件按 `/` 目录层级归类展示，支持文件夹折叠展开、路径/标题实时筛选、递归计数（`tabularFigures`）与文件夹行内 `+` 直接在当前子目录新建纸页；门缝纸条不再混入书桌。
- **卡片与分栏选中态**：宽屏 Master-Detail 列表卡片统一 `12px` 圆角；选中项采用柔和暖底（`userBubble` + `accentBorder`）替代高对比深色硬框；抽屉页采用单行 4 格柔和分段胶囊（桌面端保留图标与计数：`随手记 / 私藏匣 / 门缝纸条 / TA 的抽屉`；移动端去图标与括号计数精简为 `随手记 / 私藏匣 / 纸条 / TA的`，未读纸条与待处理请求用小琥珀点提示），计数与日期统一启用 `tabularFigures`。

---

## 5. Layout Principles（布局与留白原则）

- **断点**：`desktopBreakpoint = 920px`（`>= 920` 为桌面双栏/宽屏 Master-Detail，`< 920` 为移动单栏）。
- **间距阶梯**：以 `4px` 为基准（`4 / 6 / 8 / 12 / 14 / 16 / 20 / 24`）。
- **留白优先于分割线**：能靠间距和浅底色分层解决的区域，不加多余边框和分隔线。
- **布局自解释，拒绝多余文案（Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.）**：能靠视觉层级、位置关系、留白、图标或控件本身传达清楚的区域，不加解释性副标题、重复分组标签或说明长句；仅保留防误操作风险提示、必要参数影响说明与少量核心情感化空态文案。

---

## 6. Depth & Elevation（层级与阴影）

- **Level 0（画布）**：`mineralCanvas`，零阴影。
- **Level 1（纸面卡片 / 气泡）**：靠 `letterSurface` / `userBubble` 色差或 `1px hairline` 区分，基本无阴影（仅门缝纸条与紧急卡带极轻纸片阴影）。
- **Level 2（输入台）**：双层柔阴影（浅色 `alpha: 0.03 + 0.05`；深色 `alpha: 0.16 + 0.22`），聚焦时微升。
- **Level 3（轻玻璃浮层 / 弹窗 / `/` 菜单）**：`PsyberGlassSurface` 模糊 + `0.85px` 细描边 + 柔散投影。

---

## 7. Do's and Don'ts（设计红线）

- **Do**：坚持「纸做内容底、玻璃做浮层器皿」；在暖纸白与曜夜暖黑双态下验证文字对比度；让低频功能收进 `/` 命令或二级面板，保持对话面纯净。
- **Don't**：不要把 `BackdropFilter` 铺满滚动列表；不要用纯黑 `#000000` 或纯蓝/荧光绿大按钮破坏静室氛围；不要给无边框胶囊气泡加生硬黑框；不要在主界面裸露情绪数值、好感度进度条或数据库 ID。

---

## 8. Responsive Behavior（响应式策略）

- **窄屏 / macOS 窄窗**：自动避让 macOS 左上角红绿灯安全区；长标题与标签组使用 `Expanded` / `Wrap` 防溢出；弹窗优先转圆角 `BottomSheet`。
- **触摸与点击热区**：移动端主操作按钮 `>= 34–42px`；桌面端悬停显示消息操作栏，移动端长按唤起操作弹页。

---

## 9. Agent Prompt Guide（给 AI Agent 的快速参考）

改动 Psyber UI 时请遵循：
1. 配色只用 `context.colors.*`，严禁硬编码色值（门缝纸条与紧急卡固定材质除外）。
2. 新建正文/阅读区块优先复用 `RichMessageText` 与 `PsyberTheme.readingMaxWidth`（`680px`）。
3. 新建悬浮控件优先复用 `PsyberGlassSurface`，不自写重复 `BackdropFilter`。
4. 避免堆砌不必要的次级标签与解释性描述，让布局、留白与层级自解释（Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.）。
5. 改完后务必运行 `cd app && flutter analyze --no-pub && flutter test --no-pub` 验证无回归。
