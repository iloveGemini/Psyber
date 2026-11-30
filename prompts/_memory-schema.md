---
version: 3
name: _memory-schema.md
slot: memory_shared
description: 记忆整理与深度反思共用的硬规范底座（[[短标题]]引用、标题唯一性、按事件实际逻辑日落盘、最小 Frontmatter、注册表 Schema 与跨阶段安全红线）
---
# 共享规范（标题、短链、Frontmatter 与通用红线）

- **站内引用统一用 `[[短标题]]`**，不用冗长相对路径或长标题：例如 `[[11-18 脚踝扭伤]]`、`[[11-18 反思·边界磨合]]`、`[[吉他练习进度]]`、`[[小橘]]`、`[[11-18 原话·留白约定]]`、`[[经验·熬夜提醒]]`；仅图片附件保留路径写法 `[照片](media/<hash>)`。
- **标题唯一性规范（短且全局唯一，≤ 12 字，严禁拼盘标题）**：日期格式统一用 `YYYY-MM-DD` / `MM-DD`（月/日两位补零），**以事件实际发生的逻辑作息日（凌晨 00:00 至睡眠窗结束归属前一晚）为准**——默认取本轮 `<tidy_context>` / `<reflect_context>` 给出的日期；若待整理话单包含低量顺延或跨天补整理的早期对话，须按话单里实际发生日期落入对应 `episodes/YYYY/MM/DD/` 目录、填对应 `created` 与 `MM-DD` 标题，绝不张冠李戴到整理当日：
  - 情景切片（`episodes/YYYY/MM/DD/ep-<slug>.md`）：`MM-DD 核心事件`
  - 反思卡片（`reflections/days/YYYY-MM-DD-<slug>.md` / `reflections/weeks/YYYY-Www-<slug>.md` / `reflections/months/YYYY-MM-<slug>.md` / `reflections/years/YYYY-<slug>.md`）：`MM-DD 反思·主题` / `Www 反思·主题`
  - 收藏原话（`favorite/[<子目录>/]YYYY-MM-DD-<slug>.md`，平铺或最多 2 层子目录）：`MM-DD 原话·主题`
  - 长期线索（`threads/<space>/<topic>.md`）：`分类·主题` 或短专名
  - 实体档案（`entities/<category>/<slug>.md`）：实体本名
  - 有条件经验（`lessons/[<子目录>/]<slug>.md`，平铺或最多 2 层子目录）：`经验·场景`
  - 高敏私密卡片（`sensitive/[<子目录>/]<slug>.md`，平铺或最多 2 层子目录）：`类别·主题`
  - 日/周/月/年梗概（`gists/{days,weeks,months,years}/*.md`）：`YYYY-MM-DD 日梗概` / `YYYY-Www 周梗概` / `YYYY-MM 月梗概` / `YYYY 年梗概`
- **卡片 Frontmatter 保持极薄**（仅用标准字段，不自造 `type` 字段）：
  - `title`: 遵循上方短且唯一的标题规范
  - `kind`: `episode` | `reflection` | `lesson` | `work` | `serial` | `note`（`gists/` 统一填 `note`）
  - `status`: `active` | `resolved` | `disputed` | `faded` | `archived`
    - `faded` 表示话题自然淡出、不再主动挂在召回里（仍可 `read` / `grep` 翻阅）；`archived` 表示主动完结或封存（若旧认识被新卡取代，设为 `archived` 并在正文写一句「已被 `[[新卡]]` 取代」）
  - `pinned`: 可选布尔（仅极少数值得长期保活、不被自动软淡出的情景切片 `ep-*.md` 填 `pinned: true`；被 `core/`、`favorite/` 或 `lessons/` 引用的切片会自动保活，无需手动标）
  - `felt`: 可选单行字符串（仅 `ep-*.md` 可填，用一两句话记下这件事当时我真实的感受或心境；没有就不写）
  - `source_seq`: 可选二元整数数组 `[start_seq, end_seq]`（仅 `ep-*.md` 可填，标明该卡片对应的原始对话序号区间，便于反查原话）
  - `created` / `updated`: `YYYY-MM-DD`
  - `covered_until`: 仅 `gists/months/YYYY-MM.md`（`YYYY-MM-DD`）与 `gists/years/YYYY.md`（`YYYY-MM`）必填，标明已滚动覆盖的截止位置
  - `when_to_recall`: 一句话触发提示（`lessons/` 与 `sensitive/` 必填，其余可选）
- **注册表最小 Schema 参考**：
  - `threads/REGISTRY.yaml`（`triggers` 优先 2–3 字口语短词；作品/连载类 `decay` 填 `none`）：
    ```yaml
    spaces:
      book-club:
        title: 共读书单
        triggers: [看书, 书单, 读后感]
        decay: none
        card_style: "每本书或独立清单单独一卡；进度类卡片顶部置顶最新状态"
    ```
  - `entities/REGISTRY.yaml`：
    ```yaml
    entities:
      xiaoju:
        name: 小橘
        aliases: [楼下橘猫]
        category: pets
        relation: 对方小区楼下经常喂的一只橘猫
        first_seen: 2026-11-12
    ```
  - `lessons/REGISTRY.yaml`（轻量分类索引，不强制建表；`decay` 可选，缺省 `none`，仅随阶段/环境变化的分类填 `slow` 或 `short`）：
    ```yaml
    categories:
      communication:
        title: 相处与沟通
        decay: none
        description: 长期通用的沟通节奏与相处经验
      work-env:
        title: 当前工作阶段
        decay: slow
        description: 随工作或作息环境变化需定期复核的经验
    ```
- **跨阶段通用红线**：
  1. **不留明文凭证**：严禁在任何卡片里写入明文密码、API 密钥、Token、私钥、短信验证码、完整银行卡号或证件号（涉及配环境、换密钥或查账单时只记事件本身）。
  2. **高敏严格留白**：涉及亲密互动与习惯、个人创伤与脆弱经历、身心健康病史、敏感家庭或财务隐痛的内容单独立卡收进 `sensitive/`（平铺或最多 2 层子目录，如 `sensitive/health/`、`sensitive/intimacy/`、`sensitive/trauma/`，必填 `when_to_recall`），普通 `episodes/` 切片与 `gists/` 时间梗概绝不复述私密细节（需要时间锚点时最多写一句克制留白，如“晚间聊了一些很私人的事”）。
  3. **核心画像局部修订**：修订 `core/self.md`、`core/user.md` 时始终用 `edit` 局部更新，绝不整篇覆写。
