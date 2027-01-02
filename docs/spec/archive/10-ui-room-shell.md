# Spec 10 · 「静室」空间壳（RoomShell）、材质分层与 `/ command` 交互规范

> **状态**：已归档（2027-01-01，Phase 1–3 已全量落地；空间架构已由 [`../12-living-spaces-and-activity-flow.md`](../12-living-spaces-and-activity-flow.md) 与 [`../13-turntable-player-redesign.md`](../13-turntable-player-redesign.md) 演进覆盖，材质规范沉淀于 [`DESIGN.md`](../../../DESIGN.md)，`/ command` 交互规范已并入 [`../04-api-and-flutter.md`](../04-api-and-flutter.md) §5.4，本文仅作历史设计决议备查）
> **目标**：将 Flutter 客户端从「以聊天为唯一根页、其他功能藏在侧栏二级跳转」演进为「**对话 / 空间 / 架子**」三足鼎立的静室空间壳，确立「纸做内容底、玻璃做浮层器皿」的材质分层，并将低频对话动作统一收拢进 `/ command`，同时为后续「记忆星图」预留沉浸画布插槽。

---

## 1. 信息架构：3 个纯粹一级空间 + 1 层全局共处态

### 1.1 一级空间（平级切换）

| 一级入口 | 定位 | 内部二级结构 | 说明 |
| :--- | :--- | :--- | :--- |
| **对话** | 当下实时交流（默认落点） | 无 | 纯粹聊天流 + 输入区；低频动作收归 `/ command` |
| **空间** | 独处书写、安放物件与回看过去 | **书桌** · **抽屉** · **星图**（预留） | 抽屉内部拍平为单行 3 项：`随手记` / `私藏匣` / `TA 的抽屉`，避免三层 Tab 套娃 |
| **架子** | 共同经历的媒介档案 | **影视 / 音乐 / 书房**（已落地）· 未来扩展轻游戏 | 未来活动中心品类均收在架子内，不再新增一级入口 |

> **边界与角标**：
> - 「设置 / 双人状态签 / 外观色板」不占一级主空间：桌面端留在左侧栏顶部与底部工具行；移动端收进左上角「门态/头像胶囊」触发的轻抽屉/面板中，保证底栏 100% 是生活空间。
> - 「抽屉」待处理的双向查阅请求角标（`pendingIncomingDrawerRequestCountNotifier`）同步透出在「空间」一级入口与「抽屉」二级入口上。
> - 移除左侧栏冗余的「门缝纸条归档（`door_notes_archive_entry`）」（书桌页已直接投影门缝纸条）。

### 1.2 全局共处态（上提至壳层，跨空间不断流）

- **`ActivityBannerSlot`**（放映伴看实时状态条）与右上角**常用活动入口**（伴看 / 一起听）由 `RoomShell` 托管，切到书桌、抽屉、架子或未来星图时保持可见与状态同步。
- **`MusicMiniCapsule`**（迷你唱片胶囊）上提至 `RoomShell` 顶层 `Stack`，全应用跨页悬浮不中断。

---

## 2. 双端布局规范（`PsyberTheme.desktopBreakpoint = 920`）

### 2.1 桌面端（macOS `>= 920px`）

- **左侧常驻空间栏（248px，支持 `⌘\` 折叠）**：
  - **顶部**：`DualStatusCard`（双人头像、门态、状态签，保留现状）。
  - **中部空间导航**：
    - `对话`
    - `空间`（默认展开 3 个轻量子项：`书桌` / `抽屉` / `星图（敬请期待/按需开启）`，一步直达，无需二次切换）
    - `架子`
  - **底部**：极简工具行（设置 `⌘,` · 唱片 · 外观色板）。**移除原 `_ContextSessionFooter`（「本段对话 / 存记忆换段」迁入 `/wrap`）**。
- **右侧主画布**：
  - 使用 `IndexedStack` 承载一级/二级核心页，切空间**不再 `Navigator.push` 覆盖侧边栏**，聊天滚动位置、输入草稿、流式输出全程保活。
  - 二级详情（如 `ShelfDetailPage`）仅在右侧主画布区域内推入或展开，保持左侧导航感。
  - **宽屏分栏阅读（已落地）**：`DeskPage` 与 `DrawerPage` 在宽屏下采用「左侧列表 + 右侧阅读/编辑分栏（Master-Detail）」，窄屏保持弹窗/底栏交互。

### 2.2 移动端（iOS `< 920px`，与 `DESIGN.md` §4.3 对齐）

- **跨端同构左抽屉**：保留左侧滑出抽屉（`LeftArchiveDrawer`，支持左边缘右滑与左上角按钮呼出），收拢「双人状态 + 外观 + 设置 + 一级空间导航」。
- **顶部轻量浮栏**：
  - 左侧：**门态/头像入口**（点击呼出 `LeftArchiveDrawer`）。
  - 中央：当前空间标题（对话页保留紧凑玻璃门态胶囊；空间页承载 `书桌 · 抽屉 · 星图` 二级分段胶囊；架子页显示标题与搜索/添加动作）。
  - 右侧：**常用活动入口**（伴看 / 一起听，带活跃绿点）。
- **底部空间留白**：
  - **对话页**不放底栏，把完整底部留给 `AdaptiveComposer` 与长阅读空间；
  - **独处页**（`书桌` / `书架` / `唱片机` / `影院`）不再挂载底部悬浮切换胶囊，统一经由左上角按钮或左边缘右滑打开 `LeftArchiveDrawer` 切换空间（为阅读、浏览与星图保留完整底部空间）。

### 2.3 未来「记忆星图」沉浸插槽

- `RoomShell` 预留 `fullBleed` 视图标记：切换至「星图」时，自动隐藏底纸微纹理（`PaperGrainOverlay`），桌面端可选微缩侧栏，移动端顶部二级切换条转为半透明浮层胶囊，把完整视口交给星图画布。

---

## 3. 材质分层：纸做内容底，玻璃做浮层器皿

| 层级 | 适用范围 | 材质策略 |
| :--- | :--- | :--- |
| **内容承载面** | 聊天正文、书桌便签、抽屉随手记/私藏匣、火漆时间胶囊、架子详情 | **严格保持纸质风**：沿用 2 套暖纸日夜双态 `PsyberPalette`（`warmPaper` / `obsidianNight`）、`PaperGrainOverlay` 与衬线排版，保证长阅读安静耐看 |
| **浮层与控件器皿** | 移动浮动底栏、顶部浮栏、`MusicMiniCapsule`、`/` 命令浮层、未来星图浮控条 | **克制玻璃感**：新增 `PsyberGlassSurface`（轻度 `BackdropFilter` 模糊 + 对应色板高透明底色 + 0.5–1px 微高光描边），仅用于小面积悬浮控件，避免大面积滚动列表掉帧 |
| **原生系统浮层** | macOS `CinemaOverlayController.swift` 全屏影院悬浮窗 | 直接使用 SwiftUI 原生系统玻璃材质（`.ultraThinMaterial` / 系统 Liquid Glass 适配） |

---

## 4. 对话页 `/ command` 体系

将低频动作从常驻 UI 中剥离，统一收拢进输入框命令面板，界面零多余按钮。

### 4.1 首批命令清单

| 命令 | 中文别名 | 类型 | 行为与反馈 |
| :--- | :--- | :--- | :--- |
| `/wrap` | `/换段` `/存记忆` | **立即执行** | 调用 `wrapUpMemorySession()`；命令项右侧实时显示本段上下文水位（如 `42%`），完全替代 `_ContextSessionFooter` |
| `/note` | `/纸条` `/留纸条` | **消息修饰胶囊** | 在输入框生成可取消的 `[纸条 ×]` 胶囊；发送后自动复位，支持文字/图片/语音，不打扰对方即时回复 |
| `/urgent` | `/紧急` `/有急事` | **消息修饰胶囊** | 生成琥珀色 `[紧急 ×]` 胶囊（关门态保留轻量二次确认）；发送后自动复位，兼容文字/图片/语音条 |

> **后端小补齐（可选，按需随 Phase 1/2 落地）**：当前 `POST /api/v1/chat/messages` 已支持 `urgent: true`，但 `door_note` 仅在 `door.state.isDoorNoteMode` 下自动触发。若希望**门开着时也能用 `/note` 主动留纸条**，需在后端 `POST /api/v1/chat/messages` 增补可选字段 `doorNote?: boolean`（向下完全兼容）。

### 4.2 交互细节

- **呼出方式**：
  - 输入框首位键入 `/` 或中文全角 `／` 自动在输入框上方弹出命令浮层，支持方向键/Tab/回车选中及中英文模糊过滤；
  - 输入框左侧提供极轻量的快捷入口（或在 `+` 菜单内置「命令 `/`」），照顾移动端单手点选。
- **关门态体验**：
  - 移除 `AdaptiveComposer` 顶部原有的「门关着 / 有急事」常驻操作条；
  - 关门或休息时，输入框 placeholder 温柔提示：`门关着，发出去会变成门缝纸条 · 输入 / 可用紧急通道`。

---

## 5. 涉及文件与组件拆分清单

### 新增文件（Flutter `app/lib/`）
- `features/shell/room_shell.dart`：顶层空间壳（桌面左栏 + 移动左抽屉 `LeftArchiveDrawer` + `IndexedStack` + 全局快捷键 + `ActivityBannerSlot`；移动端已移除 `_SolitudeBottomSwitcher`）
- `features/space/space_hub_page.dart`：「空间」容器页（承接 `书桌 / 抽屉 / 星图占位` 二级切换与沉浸模式标记）
- `features/space/starmap_slot.dart`：未来记忆星图沉浸画布占位插槽（`StarMapCanvasSlot`）
- `features/chat/widgets/slash_command_menu.dart`：`/` 命令浮层与输入框胶囊态组件（`/wrap`、`/note`、`/urgent`）
- `shared/glass_surface.dart`：`PsyberGlassSurface` 统一轻玻璃容器（适配暖纸日夜双态色板）

### 改造文件
- `main.dart`：登录并完成创世后根页由 `ChatPage` 切换为 `RoomShell`
- `features/chat/chat_page.dart`：剥离壳层职责（`Scaffold`/侧栏/快捷键/`ActivityBannerSlot`/`MusicMiniCapsule`），专注聊天时间线与输入区
- `features/chat/widgets/adaptive_composer.dart`：接入 `SlashCommandMenu` 与消息修饰胶囊，精简关门态顶部按钮条，更新 placeholder 提示
- `features/chat/widgets/app_drawers.dart`：精简为桌面空间侧栏（展开 `空间` 子项、移除 `_ContextSessionFooter` 与 `door_notes_archive_entry`）与活动浮层
- `features/chat/widgets/door_threshold_bar.dart`：移动端顶栏适配玻璃材质，左侧按钮呼出 `LeftArchiveDrawer`
- `features/space/desk_page.dart`、`features/space/drawer_page.dart`、`features/hub/shelf_page.dart`：增加 `embedded: bool` 嵌入模式（去掉重复 `AppBar` 返回键）；`DrawerPage` 内部拍平为单行 3 项（`随手记 / 私藏匣 / TA 的抽屉`）

---

## 6. 分期落地计划

- **Phase 1 · 空间壳与信息架构落地（已落地）**
  - 新建 `RoomShell`、`SpaceHubPage`、`StarMapCanvasSlot`、`PsyberGlassSurface`（移动端后续已收敛为统一左抽屉 `LeftArchiveDrawer` 切换，移除底部胶囊）；
  - `ChatPage` / `DeskPage` / `DrawerPage` / `ShelfPage` 接入 `IndexedStack` 嵌入模式；
  - `DrawerPage` 内部拍平为单行 3 项；清理侧栏冗余「门缝纸条归档」。
- **Phase 2 · `/ command` 落地与对话页减负**
  - 上线 `SlashCommandMenu`（`/wrap`、`/note`、`/urgent`）与输入框修饰胶囊；
  - 移除侧栏 `_ContextSessionFooter` 与关门态常驻「有急事」条；
  - 视需要补齐后端 `POST /api/v1/chat/messages` 的可选 `doorNote?: boolean` 支持。
- **Phase 3 · 桌面端体验打磨与星图插槽就绪**
  - [x] 完善 `fullBleed` 沉浸模式与星图入口占位（`StarMapCanvasSlot`），待记忆星图开发时直接接入；
  - [x] 宽屏下 `DeskPage` / `DrawerPage` 升级为列表 + 右侧分栏阅读/编辑（已落地，窄屏保持弹窗/底栏交互）。

### 验证基线
- 同步更新 `app/test/psyber_app_test.dart` 与 `app/test/cinema_overlay_test.dart` 中涉及侧栏/换段/紧急按钮 Key 的用例；
- 每阶段收口均需通过 `flutter analyze --no-pub` 与全量 `flutter test --no-pub`。
