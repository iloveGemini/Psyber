# Spec 11 · 多模态能力分层、实测探针与统一分流架构

> **状态**：已落地（v1.0，2026-12-15；Phase 1 能力分层与分级探针、Phase 2a 统一 `ModalityRouter` 与四处分流收口、Phase 2b `media_wire` + `MediaDigestClient` 收口、Phase 3 设置页三层能力徽章与探针交互、Phase 4 Google/Vertex 原生视频双路线已全量落地并通过全量回归验证）
> **目标**：把「模型自身能力 / 中转站与协议能力 / Psyber 代码路线能力」三层正交维度彻底拆清；通过按需触发的分级实测探针（Probe）替代脆弱的静态猜测；用统一的 `ModalityRouter` 与底层编码层收口 `chat` / `digest` / 扩展工具四处重复的模态分流与降级逻辑，为即将接入的**视频模态**铺平无痛扩展底座。

---

## 1. 现状痛点与设计原则

### 1.1 当前代码中的 5 处结构性冲突

| 问题 | 代码位置 | 现有行为与隐患 |
| :--- | :--- | :--- |
| **三层能力混作一团** | `llm/router.ts` (`isAudioCapableSlotModel`) | 单一布尔函数同时混入 `kind` 白名单（代码路线）、`models.dev` / 正则猜测（模型先验）与 `modelOverrides`（用户覆写），却完全感知不到中转站是否透传 `input_audio` 或支持的音频格式。 |
| **视觉与音频摘要槽位回落打架** | `engine/direct.ts` (`isDigestSlotConfigured`) vs `llm/audio_digest.ts` (`resolveByokSlot("digest")`) | 视觉摘要严格要求显式配置 `slots.digest`（不回落 `chat`），音频摘要却静默按 `digest -> memory_task -> chat` 回落；同一套配置下两种模态行为割裂。 |
| **图片「静默变瞎」与目录缺失时乐观误放行** | `llm/router.ts` (`toPiAiInputModalities`) & `engine/direct.ts` | `pi-ai` 已在 `transform-messages` 内对 `model.input` 不含 `image` 的模型自动把图片块替换为 `(image omitted: model does not support images)` 占位，所以**不需要 Psyber 再造一层通用剥图**。真正的缺口有二：① 模型目录查不到时 `toPiAiInputModalities` 默认 `["text", "image"]`，纯文本模型（常见于中转站自定义模型）被乐观放行后上游报错；② 目录明确标注纯文本时，图片被 `pi-ai` 静默替换为占位，既不走同步视觉摘要，也不向模型说明来源，等于当轮「静默变瞎」。 |
| **四处复制粘贴的三段式分流** | `engine/direct.ts`、`extensions/view_media.ts`、`extensions/music/listen.ts`、`extensions/cinema.ts` | 「主模型直传 → 摘要模型同步解析 → 文本降级」在 4 个入口各自维护一套分支，后续加视频会继续复制膨胀。 |
| **协议编码双轨 + 废弃槽位** | `llm/client.ts` (`onPayload` hack) vs `llm/audio_digest.ts` (手写 `fetch`)；`config.ts` (`slots.vision`) | 聊天走 `pi-ai` 占位符改包，摘要又手写两套直连 HTTP + Vertex ADC 特判；`slots.vision` 未接入任何调用路由，仅残留在 `router.ts` 模型发现列表（`discoverProviderModels` 的 `configuredRefs`）里。 |

### 1.2 核心设计原则

1. **可用能力 = 三层交集**：$\text{Effective} = \text{CodeRoute} \cap (\text{ManualOverride} \text{ or } \text{ProbeResult} \text{ or } \text{CatalogPrior})$。代码本身没实现的协议路线直接硬拦截，绝不让用户误配或误测。
2. **克制的按需探针，不做全量后台盲测**：仅在用户点“测试能力”、首次绑定模型，或运行期命中多模态协议报错提示重测时触发；带语义内容校验，防中转站 HTTP 200 静默丢块。
3. **单一分流真源**：所有聊天附件、影院拼图/音频回溯、听歌、查看媒体、未来视频片段，全部经由 `ModalityRouter` 决策，调用方不再手写 `supportsX ? ... : canSummarize ? ...`。
4. **摘要职责解耦**：明确区分「后台异步历史归档摘要」与「前台同步模态代理解析」的回落边界。
5. **严守单向依赖**：能力裁决、探针与分流决策全部落在 `llm/` 层；`extensions/`（Tier 3 工具，属 `tools` 圈）只依赖 `llm/` 与注入接口，绝不反向 import `engine/`。
6. **不知道就说不知道**：`unknown` 不等于 `supported`，每个模态的 `unknown` 默认行为在本规程写死（§2.2），不留「按配置策略决定」的模糊地带。

---

## 2. 三层能力模型与数据结构

### 2.1 第一层：代码静态协议矩阵（`CodeRouteMatrix`）

新增 `server/src/llm/capabilities.ts`，声明当前 Psyber 代码在各 `PiAiApi` 下**实际已实现编码与传输**的模态、格式与体积上限。只要代码没补齐对应协议（例如当前 `openai-responses` 未实现音频输入封装），该层直接返回 `supported: false`。

```ts
export type MediaModality = "image" | "audio" | "video";

export type PiAiApiName =
  | "anthropic-messages"
  | "openai-responses"
  | "google-generative-ai"
  | "google-vertex"
  | "openai-completions";

export type AudioWireFormat = "mp3" | "wav" | "m4a" | "ogg" | "flac" | "webm";
export type VideoWireTransport = "inline" | "file_api" | "keyframes_fallback";

export interface CodeModalitySpec {
  supported: boolean;
  /** 代码层当前能正确编码的格式白名单（空表示通用） */
  formats?: readonly string[];
  /** 内联 base64 的建议硬上限（字节），超出自动转降级或后续走 File API */
  maxInlineBytes?: number;
  /** 视频专属传输模式（仅 video 有效） */
  videoTransport?: readonly VideoWireTransport[];
  /** 不支持时展示给设置页的简短原因 */
  unsupportedReason?: string;
}

export type CodeRouteMatrix = Record<PiAiApiName, Record<MediaModality, CodeModalitySpec>>;
```

初期矩阵定义（与当前代码实情对齐）：

| 协议 (`PiAiApiName`) | `image` | `audio` | `video`（Phase 4 接入） |
| :--- | :--- | :--- | :--- |
| `google-generative-ai` / `google-vertex` | 支持（`jpeg/png/webp/gif`） | 支持（`mp3/wav/m4a/ogg/flac/webm`，`inlineData` ≤ 15 MB） | 支持（`mp4/webm`，`inline` ≤ 15 MB，超限降级抽帧或走 File API） |
| `openai-completions` (`openai-compat` / `openrouter`) | 支持（`data:image/*`） | 支持（`wav/mp3`，`m4a` 视网关实测决定） | 仅在网关实测支持 `video_url`/兼容块时开放，默认走抽帧+音轨降级 |
| `anthropic-messages` | 支持（`jpeg/png/webp/gif`） | 暂不支持（协议无音频输入） | 暂不支持（自动走抽帧降级） |
| `openai-responses` | 支持 | 暂不支持（待补齐 `input_audio` 封装后再放开） | 暂不支持（自动走抽帧降级） |

> **体积口径**：`maxInlineBytes` 一律按**原始字节**（base64 编码前）计。base64 会膨胀约 4/3，而各家限制多按整个请求体计算，所以上限需按「编码后请求体 + 文本上下文」留余量反推，不能直接照抄官方数字。表中 15 MB 为占位值；图片还需补各家单张上限（如 Anthropic 单图约 5 MB，超限复用现有 `core/image_compress.ts` 压缩）。**Phase 1 落地前须按各家官方文档当时数值逐项核对再写入常量**，并在常量旁注明出处与核对日期。

### 2.2 第二层与第三层：探针结果与最终合并视图

```ts
export type CapabilityStatus = "supported" | "unsupported" | "unknown";
export type CapabilitySource =
  | "code_limit"   // 第一层：当前代码/协议未实现该路线（最高优先级硬拦截）
  | "override"     // 用户在设置页手动覆写（仅能在 code_limit 允许范围内生效）
  | "probe"        // 实测探针结果（按 provider + baseUrl + model + routeVersion 缓存）
  | "catalog"      // models.dev / 内置快照先验
  | "heuristic";   // 模型名规则兜底

export interface ModalityCapabilityState {
  status: CapabilityStatus;
  source: CapabilitySource;
  /** 音频/视频已实测通过的格式集合（例如 ["wav", "mp3"]，用于决定是否需要转码） */
  verifiedFormats?: string[];
  /** 实测失败或代码受限时的诊断文案（供设置页 tooltip / 调试日志） */
  reason?: string;
  /** 最近一次实测时间戳（Unix 毫秒） */
  probedAt?: number;
}

export interface ResolvedModelCapabilities {
  providerId: string;
  modelId: string;
  api: PiAiApiName;
  text: { status: CapabilityStatus; latencyMs?: number; probedAt?: number };
  image: ModalityCapabilityState;
  audio: ModalityCapabilityState;
  video: ModalityCapabilityState;
  toolCall: CapabilityStatus;
  reasoning: boolean;
}
```

**裁决优先级（严格单调）**：
1. `CodeRouteMatrix[api][modality].supported === false` → 强制返回 `{ status: "unsupported", source: "code_limit" }`（防止手工覆写把不存在的协议强行打开）。
2. `provider.modelOverrides[modelId].inputModalities` 显式声明 → 返回 `source: "override"`。
3. 命中有效探针缓存（`model_probe_cache.json`）→ 返回 `source: "probe"`。
4. `ModelCatalogService.lookup(...)` 命中 `inputModalities` → 返回 `source: "catalog"`。
5. 兜底启发式（如 `gemini-*`、`gpt-4o-audio*` 判音频支持）；均未命中则返回 `{ status: "unknown", source: "heuristic" }`。

**覆写语义**：沿用现有 `modelOverrides[modelId].inputModalities` 数组语义——数组一旦存在即对 `image` / `audio` / `video` **全部**生效（列入为 `supported`，未列入为 `unsupported`），不做逐模态半覆写，避免用户只想加音频却意外关掉图片时无从察觉（设置页需在覆写编辑处一次展示三项勾选）。

**`unknown` 的默认路由行为（写死，不新增配置项）**：

| 模态 | `unknown` 时 | 理由 |
| :--- | :--- | :--- |
| `image` | 按 `supported` 直传（与当前行为一致，零回退） | 主流聊天模型绝大多数支持看图；万一不支持，运行期 4xx 走 §3.3 被动降级提示；`pi-ai` 仍会对明确纯文本模型自动占位。 |
| `audio` | 按 `unsupported` 处理（走同步摘要或文本降级） | 音频直传支持面窄，乐观放行大概率触发上游报错或被中转站静默吞掉。 |
| `video` | 按 `unsupported` 处理（走 `decompose` 抽帧+音轨） | 同上，且分解路线对任何带视觉模型都可用。 |

> 未来若确需让部署者把 `image` 的 `unknown` 改为保守，再新增 `llm.capabilityPolicy.imageUnknown: "optimistic" | "conservative"`（默认 `"optimistic"`），届时按 AGENTS 写明影响；在出现第二个真实需求前不提前加。

### 2.3 探针缓存落盘结构（`<dataDir>/model_probe_cache.json`）

不污染 `config.json`（用户配置保持干净可 diff），独立存放在 `<dataDir>/model_probe_cache.json`（与 `model_catalog_cache.json` 同级，走 `atomicWriteFile`）：

```ts
export interface ModelProbeCacheEntry {
  /** 缓存键：sha256(`${providerId}|${kind}|${api}|${normalizedBaseUrl}|${modelId}|v${CODE_ROUTE_VERSION}`) */
  key: string;
  providerId: string;
  modelId: string;
  api: PiAiApiName;
  baseUrl?: string;
  routeVersion: number;
  updatedAt: number;
  results: {
    text?: ProbeModalityRecord;
    image?: ProbeModalityRecord;
    audio?: ProbeModalityRecord;
    video?: ProbeModalityRecord;
  };
}

export interface ProbeModalityRecord {
  status: "supported" | "unsupported";
  /** 细粒度分类：便于区分「真不支持」「中转站静默丢块」「临时超时/429」 */
  verdict:
    | "pass"
    | "protocol_rejected"   // 4xx 明确拒绝该内容类型或字段
    | "silently_dropped"    // HTTP 200 但语义校验未通过（中转站静默忽略多模态块）
    | "transient_error"     // 超时 / 5xx / 429：不写入 unsupported 负缓存！
    | "inconclusive";       // 空回复 / 被截断 / 无法判定：不写入负缓存，仅提示重测
  verifiedFormats?: string[];
  latencyMs: number;
  detail?: string;
  probedAt: number;
}
```

**关键防误杀规则**：
- `transient_error`（超时、网络抖动、429 限流、5xx）**绝不写入 `unsupported` 负缓存**，避免中转站抽风一次把模型永久标瞎/标聋。
- `baseUrl`、`kind`、`modelId` 或 `CODE_ROUTE_VERSION`（代码新增某协议支持时递增）任意一项变化，旧缓存自动失效。
- 不确定结果（`inconclusive`，见 §3.1：空回复、被 `maxTokens` 截断、回复无法判定）同样**不写负缓存**，只在本次接口返回中提示「建议重测」。
- 默认 TTL：正结果 30 天，负结果 7 天（用户随时可手动重测或一键清除）。

---

## 3. 分级实测探针协议（Probe）

### 3.1 预置极小夹具（Fixtures）与语义校验

全部夹具以常量 Base64 内嵌在 `server/src/llm/probe_fixtures.ts`（总计 < 15 KB，零外部文件依赖、零运行时 ffmpeg 依赖）：

| 探针级别 | 夹具内容与大小 | Prompt 指令 | 语义通过判定（防假阳性） |
| :--- | :--- | :--- | :--- |
| **`text`** | 无 | `Reply with exact word: PONG` | 返回包含 `pong`（忽略大小写） |
| **`image`** | 32×32 纯正红色 PNG（~120 B） | `What color is this image? Reply with one word (e.g. red, blue, green).` | 返回命中 `red` / `红`（中转站丢图时模型通常会回复“我看不到图片”或瞎猜） |
| **`audio`** | 0.8s 极短清晰语音 MP3/WAV（~4 KB，清晰朗读数字 `"seven"` 或 `"7"`） | `What single number is spoken in this audio? Reply with only the digit.` | 返回命中 `7` / `seven` / `七`。对 `openai-completions` 网关默认先测 `wav`/`mp3`，通过后可按需测 `m4a` 记录 `verifiedFormats` |
| **`video`**（Phase 4） | 1.0s 64×64 2 帧极小 MP4（~6 KB，前半秒纯红、后半秒纯蓝） | `This short video switches from one solid color to another. Reply as: COLOR1 -> COLOR2` | 返回同时按序命中 `red`/`红` → `blue`/`蓝`（防止只截首帧或静默丢视频的网关蒙混过关） |

**判定规则（防误杀）**：
- 回复命中期望答案 → `pass`；
- 回复非空、未截断、但明确未命中（如「我看不到图片」「无法播放音频」或答错）→ `silently_dropped`；
- 回复为空、`stopReason` 为长度截断（推理模型把额度花在思考链上）或只有思考无正文 → `inconclusive`，**不判为不支持**；
- 4xx 且错误体指向内容类型 / 字段不支持 → `protocol_rejected`；超时 / 429 / 5xx / 网络错误 → `transient_error`。

> **成本与耗时控制**：单次完整探测（`text` + `image` + `audio`）输入极小（夹具总计 < 15 KB），`maxTokens: 256`（给关不掉思考的推理模型留出正文空间，防止被截断成空回复误判），`thinkingLevel` 能关则关，单模态硬超时 12 秒。探针消耗真实额度，只由用户手动触发或保存时显式勾选触发，绝不进自动化测试（测试一律 mock）。

### 3.2 HTTP 接口设计（向下兼容现有 `/api/v1/llm/test`）

保留现有 `POST /api/v1/llm/test`（实现位于 `server/src/api/admin_routes.ts`，探测逻辑在 `llm/router.ts` 的 `testModelConnection`）行为不变，扩展可选参数：

- `probe?: ("text" | "image" | "audio" | "video")[]`：要实测的模态列表；
- `force?: boolean`（默认 `false`）：`true` 时跳过 `model_probe_cache.json` 中仍在 TTL 内的结果强制重测并覆盖写回；`false` 时命中有效缓存的模态直接返回缓存（`source: "probe"`，附 `probedAt`），不发网络请求。

- **默认调用（不传 `probe`）**：仅跑 `text`（或专用 `decision/embedding/image_gen` 探活），保持 100% 向下兼容，速度最快。
- **能力探测调用（传入 `probe: ["text", "image", "audio"]`）**：
  1. 先跑 `text`，若连通失败直接短路返回，不浪费后续请求；
  2. 对剩余模态先查 `CodeRouteMatrix`：代码不支持的直接返回 `{ status: "unsupported", source: "code_limit" }`，不发网络请求；
  3. 其余模态顺序或并发（并发度 2，防中转站并发限流）执行实测，写入 `model_probe_cache.json`；
  4. 返回结构：

```json
{
  "ok": true,
  "latencyMs": 1420,
  "capabilities": {
    "text": { "status": "supported", "latencyMs": 310 },
    "image": { "status": "supported", "source": "probe", "verdict": "pass", "latencyMs": 520 },
    "audio": {
      "status": "unsupported",
      "source": "probe",
      "verdict": "silently_dropped",
      "detail": "网关返回 HTTP 200 但回复未识别出音频内容，疑似未透传 input_audio",
      "latencyMs": 590
    },
    "video": {
      "status": "unsupported",
      "source": "code_limit",
      "detail": "openai-completions 路线暂走抽帧+音轨降级"
    }
  }
}
```

- 同时在 `GET /api/v1/llm/models` 的每个 `DiscoveredModelInfo` 中新增只读字段 `resolvedCapabilities?: ResolvedModelCapabilities`，设置页直接渲染每个模型的「图 / 音 / 视」徽章（实测通过 / 实测不支持 / 猜测 / 协议不支持）与“探测能力”按钮。

### 3.3 触发时机（克制原则）

1. **显式触发**：设置页新增/编辑模型后点击「测试与探测能力」，或点击单个模态徽章单独重测。
2. **首次添加 `openai-compat` / `openrouter` 聊天或摘要模型时**：UI 提供一键勾选“保存时自动探测图/音能力”（默认仅在点击保存测试时跑一次，不后台静默轮询）。
3. **运行期被动降级提示（不自动改写正缓存，只提示）**：若某次真实对话发送图片/音频收到明确的 `400 invalid content type / unsupported modality`，当轮优雅降级并向客户端发轻量提示，引导用户重测该模型。

---

## 4. 槽位语义澄清与统一 `ModalityRouter`

### 4.1 理顺 `digest` 槽位的两种职责

当前混乱的根源在于把两件不同成本敏感度的事都塞进了 `digest`：

| 场景 | 成本敏感度 | 推荐回落规则 |
| :--- | :--- | :--- |
| **后台异步历史归档摘要**（`scheduleAttachmentDigest` / `scheduleCinemaDigest`） | 高（每发图/看片后台自动跑） | **严格要求显式配置 `slots.digest`**，绝不静默回落到昂贵的 `chat` 槽位（延续 `isDigestSlotConfigured` 原则）。 |
| **前台同步模态代理解析**（主对话模型不支持某模态时，为了当轮能“看懂/听懂”而同步转文本） | 低（仅主模型盲/聋时才触发） | 优先 `slots.digest`（要求支持该模态）→ 可选回落 `slots.memory_task`（若显式配置且支持该模态）；**绝不回落回 `chat` 本身**（避免死循环或无效调用）。 |

> 同时在 `config.ts` 与 `router.ts` 中移除未使用的历史字段 `slots.vision`（读取旧 `config.json` 时忽略即可，零破坏）。

### 4.2 统一分流器：`server/src/llm/modality_router.ts`

把 `direct.ts`、`view_media.ts`、`music/listen.ts`、`cinema.ts` 四处重复逻辑全部收口到 `ModalityRouter`。**放在 `llm/` 而非 `engine/`**：`extensions/` 当前只依赖 `core/`、`llm/`、`tools/`、`store/`，若分流器放进 `engine/` 会造成内圈（tools）反向依赖外圈（engine）。拆为两部分：

- `planModalityRoute(...)`：**纯函数**决策（输入能力视图 + 媒体元信息，输出路由计划），无 I/O，便于矩阵单测；
- `executeModalityRoute(...)`：按计划执行转码 / 同步摘要，同步摘要客户端经构造参数注入（沿用现在 `AudioDigestClient` 的注入方式），不直接持有引擎状态。

```ts
export type ModalityRouteMode =
  | "direct"          // 主模型原生直传（含可选的格式转码，如 m4a -> wav）
  | "sync_digest"     // 主模型不支持，但摘要代理支持：当轮同步解析为文字注入
  | "decompose"       // 仅视频：不支持原生视频时拆解为 keyframes(image) + audio_track(audio) 再递归走管线
  | "text_fallback";  // 兜底降级为结构化文字占位符/已有字幕/歌词

export interface MediaInputItem {
  modality: MediaModality;
  mediaHash?: string;
  mimeType: string;
  bytes?: Uint8Array;
  durationSec?: number;
  /** 视频预抽帧（现有 videoClip / cinema 拼图可直接透传） */
  keyframes?: Array<{ mimeType: string; bytes: Uint8Array }>;
  /** 已有文本线索（如本地 STT 转写、歌词、字幕），用于降级兜底 */
  existingTranscript?: string;
  contextHint?: string;
}

export interface ModalityResolution {
  mode: ModalityRouteMode;
  /** 最终拼入 chatModel 消息的二进制块（direct 或 decompose 产出） */
  images: ChatImageContent[];
  audios: ChatAudioContent[];
  videos: ChatVideoContent[]; // Phase 4
  /** 需要追加到当轮文本提示里的同步解析结果或降级说明 */
  injectedText?: string;
  /** 是否需要后台异步回填历史摘要（与当轮直传正交） */
  shouldScheduleAsyncDigest: boolean;
}
```

**统一决策树**：

1. 检查目标 `chat` 槽位的 `ResolvedModelCapabilities[modality]`：
   - 若 `status === "supported"`（或 `status === "unknown"` 且按 §2.2 默认表视为可直传，目前仅 `image`）且满足 `maxInlineBytes`：
     - 若格式不在 `verifiedFormats` 内且本机可转码（如音频 `m4a -> wav`，依赖本机 `ffmpeg`，与现有 `music_listen` 切片同源），在发送前转码；**本机无 `ffmpeg` 或转码失败时不硬发**，视为该格式不支持，继续走第 3 步同步摘要 / 第 4 步文本降级；
     - 返回 `mode: "direct"`，并根据 `isExplicitDigestConfigured && digestCapabilities[modality] === "supported"` 决定 `shouldScheduleAsyncDigest`。
2. 否则，若 `modality === "video"` 且存在关键帧或可抽帧/抽音轨：
   - 返回 `mode: "decompose"`，将关键帧走 `image` 分支、音轨走 `audio` 分支，各自独立应用“直传 / 同步摘要 / 降级”。
3. 否则，检查前台同步代理槽位（`digest` → 显式 `memory_task`）的 `ResolvedModelCapabilities[modality]`：
   - 若 `status === "supported"`：在超时预算内执行同步解析，返回 `mode: "sync_digest"` 与 `injectedText`。
4. 否则：
   - 返回 `mode: "text_fallback"`，使用 `existingTranscript` 或统一格式的降级占位说明（绝不静默丢弃而不告知模型）。

### 4.3 注入文案契约（`injectedText` 与降级占位）

`sync_digest` 的解析结果、`text_fallback` 的降级说明、§4.4 备用模型剥离占位，都是拼进主对话上下文给Psyber看的文字，属于上下文拼装改动，**动笔前必须先读 [`prompts/README.md`](../../prompts/README.md)「编写铁律与提示词规范」与 [Spec 01](01-engine-tools-prompts.md)**，并遵守：

- 文案模板先落在根目录 `prompts/`（或 Spec 01 的注入片段清单）再由代码引用，不在 `llm/modality_router.ts` 里散写长句；
- 只报事实与来源：标明「由谁转述 / 哪个模态 / 媒体引用 `media:<hash>` / 为何没能直看直听」，**不用「我」替Psyber预判感受**，不给文风、不写演出动作；
- 带明确结构标记（与现有 `[音频引用: media:<hash>]`、`attachmentDigest` 体系对齐），便于跨轮历史保缓存与 `tidy` / `chat_history` 识别；
- 不裸露模型 ID 以外的内部数值（置信度、探针延迟等只进设置页与调试日志）。

### 4.4 `DynamicChatModel` 候选链的对称剥离

在 `router.ts` 的 `DynamicChatModel.stream()` 里，把目前的 `stripAudioBlocksForNonAudioModel` 升级为通用的 `stripUnsupportedMediaBlocks(messages, candidateCapabilities)`：
- **对候选链上每一个模型都生效（含主模型本身）**，不只在 429/5xx 切到 `slots.fallbacks[i]` 时才剥；覆盖当轮消息与历史消息、`toolResult` 里的 `images` / `audios` / `videos`；
- 音频 / 视频块按该候选的 `ResolvedModelCapabilities`（`unknown` 按 §2.2 视为不支持）剥离；
- 图片块仅在候选能力为明确 `unsupported` 时，通过把该候选 `Model.input` 设为 `["text"]` 交给 `pi-ai` 自带的 `downgradeUnsupportedImages` 处理，Psyber 不重复实现剥图；
- 占位文案遵守 §4.3 契约。

---

## 5. 底层多模态编码收口与视频双路线

### 5.1 消除 `client.ts` 与 `audio_digest.ts` 的双轨维护

新增 `server/src/llm/media_wire.ts`，统一负责将 `ChatImageContent` / `ChatAudioContent` / `ChatVideoContent` 编码到各底层协议 payload：
- `PiAiChatClient` 的 `onPayload` 钩子只调用 `media_wire.injectMediaParts(...)`；
- 废弃 `audio_digest.ts` 中两套手写的 `GoogleAudioDigestClient` / `OpenAiAudioDigestClient` 与 Vertex ADC 特判，改为新建统一的 `MediaDigestClient`（直接复用 `DynamicChatModel(slot: "digest")` + `media_wire`，自带 OAuth 自动续期、Vertex ADC、统一超时与错误分类）。

### 5.2 视频接入双路线（Phase 4 预留）

| 路线 | 适用条件 | 传输方式 | 说明 |
| :--- | :--- | :--- | :--- |
| **Route A · 原生视频直传** | `google-generative-ai` / `google-vertex`（或实测通过的网关），且单段未超 `maxInlineBytes`（原始字节口径，见 §2.1 注）/ ≤ `maxInlineVideoDurationSec`（默认 `90` 秒） | `inlineData: { mimeType: "video/mp4", data: base64 }`；原片超 `maxInlineBytes` 但时长未超限时，若本机可用 `ffmpeg`，仅临时压缩推理副本（保音轨、不覆盖磁盘原片），失败或仍超限再降级 Route B（更大长片段后续按需扩展 Gemini Files API） | 模型同时感知画面动作、时间连贯性与原声 |
| **Route B · 抽帧 + 音轨分解（通用降级）** | 所有不支持原生视频的模型/中转站，或超时长/超体积长视频（压缩后仍超 `maxInlineBytes` 或无 `ffmpeg`） | 客户端/桥接抽关键帧（走 `image`）+ 分离音轨（走 `audio`） | 无缝复用现有图片 + 音频直传与摘要管线，任何带视觉的模型都能“看懂”视频 |

> **视频参数分工**：`maxInlineBytes`（如 Google `14 MiB` 原始字节）是协议硬上限（base64 膨胀约 4/3，超出可能请求失败）；`llm.maxInlineVideoDurationSec`（`config.json`，单位：秒，默认 `90`，范围 `1..600`）是成本软上限（Gemini 原生视频含音轨约 290–300 Token/秒，30s ≈ 9k、90s ≈ 27k Token；调大可保留更长连贯视频但更费额度，调小更省额度但更易退回关键帧）。

---

## 6. 涉及文件清单与分期落地计划

### 新增文件（`server/src/llm/` & `server/src/engine/`）
- `server/src/llm/capabilities.ts`：`CodeRouteMatrix`、`ResolvedModelCapabilities` 三层合并裁决与 `ModelProbeCacheStore`（读写 `<dataDir>/model_probe_cache.json`）
- `server/src/llm/probe_fixtures.ts`：内嵌极小预置多模态夹具（PNG / MP3 / WAV / 预留 MP4）与语义校验器
- `server/src/llm/probe.ts`：分级探针执行器（供 `POST /api/v1/llm/test` 调用）
- `server/src/llm/media_wire.ts`：统一多模态协议编码层（供 `PiAiChatClient` 与 `MediaDigestClient` 共用）
- `server/src/llm/modality_router.ts`：统一模态分流（纯函数 `planModalityRoute` + 注入式 `executeModalityRoute`）

### 改造文件
- `server/src/core/config.ts`：清理废弃 `slots.vision` 声明（保持反序列化向后兼容）
- `server/src/llm/router.ts`：接入 `capabilities.ts` 与 `probe.ts`；替换 `isAudioCapableSlotModel` 与 `toPiAiInputModalities`（目录缺失时不再无条件 `["text", "image"]`，改由能力视图决定）；升级 `stripUnsupportedMediaBlocks`；`discoverProviderModels` 返回 `resolvedCapabilities` 并移除 `configuredRefs` 中的 `slots.vision`
- `server/src/llm/client.ts`：移除手写音频注入逻辑，改调 `media_wire.ts`；接口扩展 `capabilities: ResolvedModelCapabilities` 替代单一 `supportsAudioInput`
- `server/src/llm/audio_digest.ts`（或替换为 `media_digest.ts`）：统一支持图片/音频/视频摘要，严格对齐 `digest` 槽位回落契约
- `server/src/engine/direct.ts`、`server/src/extensions/view_media.ts`、`server/src/extensions/music/listen.ts`、`server/src/extensions/cinema.ts`：四处分支全部替换为调用 `ModalityRouter`
- `server/src/api/admin_routes.ts`：`POST /api/v1/llm/test` 支持可选 `probe` / `force` 字段
- `prompts/` 与 [Spec 01](01-engine-tools-prompts.md)：新增 §4.3 注入文案模板（同步解析 / 文本降级 / 备用模型剥离占位）
- [`docs/API.md`](../API.md) 与 [Spec 04](04-api-and-flutter.md)：`probe` / `force` / `capabilities` 返回结构、`resolvedCapabilities` 字段与设置页徽章
- Flutter 设置页（`app/lib/features/settings/`）：展示 `resolvedCapabilities` 徽章并提供“探测多模态能力”按钮

### 分期落地路线

- **Phase 1 · 能力三层模型 + 探针缓存 + `/api/v1/llm/test` 升级（零行为破坏）**
  - **契约先行**：先同步 `docs/API.md` 与 Spec 04 的新字段，再写代码；
  - 落地 `capabilities.ts`、`probe_fixtures.ts`、`probe.ts` 与 `model_probe_cache.json`（核对并写入各家体积上限常量）；
  - `POST /api/v1/llm/test` 兼容旧调用并支持 `probe: ["text", "image", "audio"]`；
  - `GET /api/v1/llm/models` 透出 `resolvedCapabilities`。
- **Phase 2a · 统一分流决策（行为收口，底层编码不动）**
  - 先按 §4.3 在 `prompts/` 与 Spec 01 定稿注入文案；
  - 落地 `llm/modality_router.ts`（纯函数决策 + 矩阵单测），替换 `direct.ts`、`view_media.ts`、`music/listen.ts`、`cinema.ts` 四处重复分流，执行层暂时复用现有 `AudioDigestClient` / 视觉摘要；
  - 统一候选链剥离守卫（§4.4）与 `digest` 回落语义（§4.1）；移除废弃 `slots.vision`；
  - 回退方式：四处调用点各自一次替换，单独提交，出问题可逐点 revert。
- **Phase 2b · 底层编码收口**
  - 落地 `media_wire.ts` 与 `MediaDigestClient`，`PiAiChatClient.onPayload` 改调 `media_wire`；
  - 退役 `audio_digest.ts` 中手写的 Google / OpenAI 直连客户端与 Vertex ADC 特判；
  - 回退方式：保留旧客户端到 2b 全量回归通过后再删除。
- **Phase 3 · 设置页能力徽章与手动覆写联动**
  - 在模型配置页展示图/音/视实测状态与一键探测按钮，中转站静默丢块时给出明确诊断文案。
- **Phase 4 · 接入原生视频双路线**
  - `media_wire.ts` 补齐 Google/Vertex `video` `inlineData` 编码；
  - `probe_fixtures.ts` 启用 2 帧变色小 MP4 探针；
  - `ModalityRouter` 开启 `video` 的 `direct` vs `decompose`（抽帧+音轨）双路线。

### 验证基线
- **离线单测**（不依赖外网，通过 mock `clientFactory` / `fetchImpl`）：
  1. 三层优先级裁决测试（`code_limit > override > probe > catalog > heuristic`）；
  2. 探针语义校验测试（模拟中转站 HTTP 200 但回复“我看不到图片/听不到声音”判定为 `silently_dropped`；模拟 429/超时判定为 `transient_error`、空回复或长度截断判定为 `inconclusive`，二者均不写负缓存；`force: false` 命中缓存不发请求）；
  3. `planModalityRoute` 矩阵测试（纯文本主模型 + 多模态摘要 → 图片/音频双双走 `sync_digest`；`unknown` 时图片直传、音频走摘要；无 `ffmpeg` 时 `m4a` 不硬发；未配 `digest` 时异步历史摘要不回落 `chat`、前台同步代理不回落 `chat`）；
  4. 候选链剥离测试（主模型与纯文本备用模型各自按能力剥离当轮与历史中的音频 / 视频块，明确纯文本候选的 `Model.input` 为 `["text"]`）；
  5. 依赖方向检查：`extensions/` 下无任何 `engine/` import。
