import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import type { Clock, TurnEnvelope } from "../core/clock.ts";
import type { DoorState, PsyberConfig } from "../core/config.ts";
import type { RuntimeLogger } from "../core/logger.ts";
import type { MediaStore } from "../core/media.ts";
import { redactSecrets, redactUnknownJson } from "../core/redact.ts";
import type { LlmCallPurpose, TelemetryStore } from "../core/telemetry.ts";
import type { AudioDigestClient } from "../llm/audio_digest.ts";
import type { ModelProbeCacheStore } from "../llm/capabilities.ts";
import type { ModelCatalogService } from "../llm/catalog.ts";
import type {
  ChatImageContent,
  ChatMessage,
  ChatModelClient,
  ChatToolCall,
  LlmErrorCode,
} from "../llm/client.ts";
import type { MediaDigestClient } from "../llm/media_digest.ts";
import type { IdentityProfile } from "../memory/genesis.ts";
import type { MemoryIndex } from "../memory/index.ts";
import type { DecisionClient } from "../core/decision.ts";
import type { EmbeddingClient } from "../memory/recall.ts";
import type {
  EventStore,
  PersistedSessionBaselineSnapshot,
  StoredEvent,
} from "../store/events.ts";
import type {
  AskUserRequest,
  AskUserResult,
  CinemaProposalCardRecord,
  DeskCardRecord,
  DrawerRequestCardRecord,
  ExpressionPayload,
  MusicHandoverCardRecord,
  PendingDoorNote,
  PendingDoorUpdate,
  PendingSystemNotice,
  ScheduleCardRecord,
  ShareCardRecord,
  ToolApprovalRequest,
  ToolApprovalResult,
  ToolRegistry,
  WatchInviteCardRecord,
} from "../tools/registry.ts";
import {
  couldBeAsideStartPrefix,
  parseMessageBlocks,
  renderBlocksForHistory,
  splitTrailingAside,
  type MessageBlock,
} from "../expression/express.ts";
import {
  formatCinemaRelayContent,
  type VoiceClipDigestInput,
} from "./digest.ts";
import type { HotTidySessionContext } from "./tidy.ts";

export const STATIC_PREFIX_PATHS = new Set([
  "core/self.md",
  "core/user.md",
  "core/boundaries.md",
  "core/mirror.md",
  "core/open.md",
  "core/state.md",
  "core/glossary.md",
]);

export const MAX_TOOL_STEPS = 24;
export const DOOR_NOTE_HISTORY_PREFIX = "[我留在门缝下的纸条]";
export const ROLLOVER_RATIO = 0.75;
export const DEFAULT_RETRY_DELAYS_MS = [1000, 3000];
export const STICKER_INJECT_LIMIT = 32;
export const STICKER_INJECT_MAX_CHARS = 1200;

export function matchesPendingDoorNote(
  candidate: string,
  pendingDoorNotes?: ReadonlyArray<{ content: string }>,
): boolean {
  const cleaned = candidate.trim();
  if (!cleaned || !pendingDoorNotes || pendingDoorNotes.length === 0) return false;
  return pendingDoorNotes.some((n) => {
    const nc = n.content.trim();
    return nc.length > 0 && cleaned === nc;
  });
}

export function isSilentWakeModelOutput(
  rawText: string,
  pendingDoorNotes?: ReadonlyArray<{ content: string }>,
): boolean {
  const asideSplit = splitTrailingAside(rawText);
  if (asideSplit.sawAsideTag && asideSplit.visible.trim().length === 0) return true;
  const trimmed = asideSplit.visible.trim();
  if (trimmed === "[SILENT]") return true;
  if (trimmed.startsWith("[SILENT]")) {
    const rest = trimmed.slice("[SILENT]".length).trim();
    if (!rest) return true;
    if (rest.startsWith(DOOR_NOTE_HISTORY_PREFIX)) {
      return matchesPendingDoorNote(
        rest.slice(DOOR_NOTE_HISTORY_PREFIX.length),
        pendingDoorNotes,
      );
    }
    return matchesPendingDoorNote(rest, pendingDoorNotes);
  }
  if (trimmed.startsWith(DOOR_NOTE_HISTORY_PREFIX)) {
    return matchesPendingDoorNote(
      trimmed.slice(DOOR_NOTE_HISTORY_PREFIX.length),
      pendingDoorNotes,
    );
  }
  return false;
}

export function couldBeSilentWakePrefix(
  rawText: string,
  pendingDoorNotes?: ReadonlyArray<{ content: string }>,
): boolean {
  const trimmed = rawText.trimStart();
  if ("[SILENT]".startsWith(trimmed)) return true;
  if (couldBeAsideStartPrefix(trimmed)) return true;

  const hasPendingDoorNotes = (pendingDoorNotes?.length ?? 0) > 0;
  const matchesPendingPrefix = (candidate: string): boolean => {
    if (!hasPendingDoorNotes || !pendingDoorNotes) return false;
    const prefix = candidate.trimStart().trimEnd();
    if (!prefix) return true;
    return pendingDoorNotes.some((n) => {
      const nc = n.content.trim();
      return nc.length > 0 && nc.startsWith(prefix);
    });
  };

  if (trimmed.startsWith("[SILENT]")) {
    const rest = trimmed.slice("[SILENT]".length).trimStart();
    if (!rest) return true;
    if (couldBeAsideStartPrefix(rest)) return true;
    if (!hasPendingDoorNotes) return false;
    if (DOOR_NOTE_HISTORY_PREFIX.startsWith(rest)) return true;
    if (rest.startsWith(DOOR_NOTE_HISTORY_PREFIX)) {
      return matchesPendingPrefix(rest.slice(DOOR_NOTE_HISTORY_PREFIX.length));
    }
    return matchesPendingPrefix(rest);
  }

  if (hasPendingDoorNotes) {
    if (DOOR_NOTE_HISTORY_PREFIX.startsWith(trimmed)) return true;
    if (trimmed.startsWith(DOOR_NOTE_HISTORY_PREFIX)) {
      return matchesPendingPrefix(trimmed.slice(DOOR_NOTE_HISTORY_PREFIX.length));
    }
  }
  return false;
}

export interface ToolProgressEvent {
  turnId: string;
  callId: string;
  name: string;
  label: string;
  kind: "general" | "screen" | "audio";
  status: "running" | "done" | "error";
  step?: number;
  previewImageUrl?: string;
  previewAudioUrl?: string;
  previewDurationSec?: number;
  /** 对外发布/写入类外部 MCP 动作的脱敏预览，或 look_at_screen 的理由 */
  detail?: string;
}

export interface JournalStepTool {
  name: string;
  label: string;
  ok: boolean;
  kind: "general" | "screen" | "audio";
  previewImageUrl?: string;
  previewAudioUrl?: string;
  previewDurationSec?: number;
  detail?: string;
}

export interface JournalStepRecord {
  step: number;
  thinking?: string;
  tools: JournalStepTool[];
}

export interface ContextUsageSnapshot {
  usedTokens: number;
  limitTokens: number;
  ratio: number;
}

export interface ActiveTurnJournalStepSnapshot {
  step: number;
  thinking?: string;
  tools: ToolProgressEvent[];
}

export interface ActiveTurnSnapshot {
  turnId: string;
  mode: "chat" | "wake";
  thinking: string;
  text: string;
  blocks: MessageBlock[];
  expressions: ExpressionPayload[];
  tools: ToolProgressEvent[];
  journalSteps: ActiveTurnJournalStepSnapshot[];
}

export interface TurnStreamCallbacks {
  onTurnStart?: (info: { turnId: string; mode: "chat" | "wake" }) => void;
  onUserMessageReordered?: (event: StoredEvent) => void;
  onThinkingDelta?: (delta: string, step?: number) => void;
  onToolProgress?: (info: ToolProgressEvent) => void;
  onTextDelta?: (delta: string) => void;
  onExpression?: (payload: ExpressionPayload) => void;
  onDeskCard?: (card: DeskCardRecord) => void;
  onMusicHandoverCard?: (card: MusicHandoverCardRecord) => void;
  onDrawerRequestCard?: (card: DrawerRequestCardRecord) => void;
  onScheduleCard?: (card: ScheduleCardRecord) => void;
  onCinemaProposalCard?: (card: CinemaProposalCardRecord) => void;
  onWatchInviteCard?: (card: WatchInviteCardRecord) => void;
  onDeskUpdated?: (info: { action: string; path?: string }) => void;
  onDrawerUpdated?: (info: { scope: "mine" | "resident" | "collections"; id?: string }) => void;
  onDrawerRequestUpdated?: (request: Record<string, unknown>) => void;
  onDoorUpdated?: (state: DoorState, note: string | null) => void;
  onResidentStatusUpdated?: (status: { moodText: string | null; updatedAt: number }) => void;
  onAvatarsUpdated?: (avatars: { userUrl?: string; residentUrl?: string }) => void;
  onDoorNotePersisted?: (event: StoredEvent) => void;
  onDoorNotesRead?: (upToId: string) => void;
  onMessageRetracted?: (event: StoredEvent) => void;
  onWakeTriggerPersisted?: (event: StoredEvent) => void;
  onAssistantPersisted?: (event: StoredEvent) => void;
  onSystemNoticePersisted?: (event: StoredEvent) => void;
  onIdentityUpdated?: (identity: IdentityProfile) => void;
  onModelSwitched?: (info: { turnId: string; model: string; reason?: string }) => void;
  onRequestApproval?: (req: ToolApprovalRequest) => Promise<ToolApprovalResult>;
  onRequestUserInput?: (req: AskUserRequest) => Promise<AskUserResult>;
  onTurnSilence?: (info: { turnId: string; ownTime: boolean }) => void;
  onTurnDone?: (info: {
    turnId: string;
    mode: "chat" | "wake";
    messageId: string | null;
    recallCount: number;
    aborted: boolean;
    silent: boolean;
    rolledOver: boolean;
    contextUsage?: ContextUsageSnapshot;
  }) => void;
  onTurnError?: (err: { turnId: string; code: LlmErrorCode; message: string; retryable: boolean }) => void;
}

const CHAT_TOOL_LABELS: Record<string, string> = {
  glob: "翻了翻记忆目录",
  grep: "在旧笔记里找线索",
  read: "翻开看了一篇记忆",
  write: "提笔写下一张记忆",
  edit: "修改了记忆片段",
  set_mood: "更新了左上角个签",
  door: "调整了门锁状态",
  customize: "调整了个人形象",
  tool_search: "翻找了工具箱",
  tool_call: "取用了扩展工具",
  look_at_screen: "看了一眼你的屏幕",
  retract_message: "撤回了一条消息",
  ask_user: "向你发起了确认/输入",
  share: "递出了一张分享卡",
  leave_door_note: "在门缝下留了一张纸条",
  drawer_private: "在自己的抽屉里忙了一会儿",
  drawer_list_user: "看了看对方抽屉露出的标题",
  drawer_request_access: "发起了一次抽屉查阅请求",
  drawer_respond_request: "回应了对方的抽屉查阅请求",
  view_media: "查看了历史媒体",
  generate_image: "画了一张图",
  chat_history: "翻查了过去的聊天记录",
  memory_history: "回溯了笔记的改动记录",
  memory_schema: "翻看了记忆写卡规范",
  user_prompt_history: "翻看了自定义提示词历史",
  schedule: "查看或调整了作息安排",
  web_search: "上网搜了一下",
  web_fetch: "去网页上查了资料",
  "mcp.huashu-chrome.tabs": "看了看浏览器标签页",
  "mcp.huashu-chrome.navigate": "打开了一个网页",
  "mcp.huashu-chrome.snapshot": "扫了一眼浏览器页面",
  "mcp.huashu-chrome.read_text": "在浏览器里读了网页正文",
  "mcp.huashu-chrome.query": "在当前网页里找了找内容",
  "mcp.huashu-chrome.scroll": "往下翻了翻网页",
  "mcp.huashu-chrome.wait": "等网页加载了一会儿",
  "mcp.huashu-chrome.learnings": "翻了翻站点浏览笔记",
  "mcp.huashu-chrome.click": "在浏览器里点了一下",
  "mcp.huashu-chrome.type": "在浏览器里输入了内容",
  "mcp.huashu-chrome.select": "在浏览器里选了一项",
  "mcp.huashu-chrome.key": "在浏览器里按了按键",
  "mcp.huashu-chrome.ask": "浏览器里遇到需要你处理的一步",
  world_webcam: "望了望远方的风景",
  bash: "在本机跑了一条命令",
  fs_list: "看了看书桌上的文件",
  fs_read: "读取了文件",
  fs_write: "写下了一份文件",
  fs_edit: "修改了一份文件",
  fs_move: "整理移动了文件",
  "cinema.status": "看了看观影进度",
  "cinema.save_character": "记下了角色定妆档案",
  "cinema.rename_character": "归并更新了角色名字",
  "cinema.get_frame_at": "回看了刚才的画面",
  "cinema.switch_window": "调整了伴看视频窗口",
  "cinema.set_mode": "切换了伴看识别模式",
  music_search: "去曲库里淘了淘歌",
  music_play: "去唱片机前换了张碟",
  music_listen: "戴上耳机听了一首歌",
  music_playlist: "翻了翻唱片架歌单",
  music_resident_library: "整理了自己的音乐收藏",
  music_comments: "看了看歌曲下的热评",
  "hub.list": "翻了翻双人架子",
  "hub.get": "查看了架子上的作品详情",
  "hub.upsert": "往双人架子里收了件新作品",
  "hub.update_progress": "更新了架子上的进度与感想",
  "hub.add_note": "在架子上留了一条批注",
  "hub.open_note": "拆开了架子上的剧透批注",
  "hub.book_toc": "翻了翻电子书目录",
  "hub.book_read_chapter": "在书房里读了一段书",
  "hub.upsert_music": "往音乐架子里收歌或添歌单",
  "hub.invite_watch": "发来了一张一起看电影的邀请卡",
};

const WAKE_TOOL_LABELS: Record<string, string> = {
  glob: "趁你不在，翻了翻记忆目录",
  grep: "趁你不在，翻找旧线索",
  read: "趁你不在，翻看了旧笔记",
  write: "趁你不在，写了一笔新笔记",
  edit: "趁你不在，整理修改了笔记",
  set_mood: "趁你不在，换了个签",
  door: "调整了门锁状态",
  customize: "趁你不在，调整了个人形象",
  tool_search: "趁你不在，翻了翻工具箱",
  tool_call: "趁你不在，取用了扩展工具",
  look_at_screen: "看了一眼你的屏幕",
  retract_message: "撤回了一条消息",
  ask_user: "趁你不在，尝试发起确认/输入（未弹出）",
  share: "留了一张分享卡",
  leave_door_note: "趁你不在，在门缝下留了一张纸条",
  drawer_private: "趁你不在，在自己的抽屉里待了一会儿",
  drawer_list_user: "趁你不在，看了看你抽屉露出的标题",
  drawer_request_access: "趁你不在，发来了一条抽屉查阅请求",
  drawer_respond_request: "趁你不在，回应了你的抽屉查阅请求",
  view_media: "趁你不在，查看了历史媒体",
  generate_image: "趁你不在，画了一张图",
  chat_history: "趁你不在，翻查了过去的聊天记录",
  memory_history: "趁你不在，回溯了笔记改动记录",
  memory_schema: "趁你不在，翻看了记忆写卡规范",
  user_prompt_history: "趁你不在，翻看了自定义提示词历史",
  schedule: "趁你不在，调整了自己的作息",
  web_search: "趁你不在，上网搜了搜",
  web_fetch: "趁你不在，去网页上查了资料",
  "mcp.huashu-chrome.tabs": "趁你不在，看了看浏览器标签页",
  "mcp.huashu-chrome.navigate": "趁你不在，打开了一个网页",
  "mcp.huashu-chrome.snapshot": "趁你不在，扫了一眼浏览器页面",
  "mcp.huashu-chrome.read_text": "趁你不在，在浏览器里读了网页正文",
  "mcp.huashu-chrome.query": "趁你不在，在当前网页里找了找内容",
  "mcp.huashu-chrome.scroll": "趁你不在，往下翻了翻网页",
  "mcp.huashu-chrome.wait": "趁你不在，等网页加载了一会儿",
  "mcp.huashu-chrome.learnings": "趁你不在，翻了翻站点浏览笔记",
  "mcp.huashu-chrome.click": "趁你不在，在浏览器里点了一下",
  "mcp.huashu-chrome.type": "趁你不在，在浏览器里输入了内容",
  "mcp.huashu-chrome.select": "趁你不在，在浏览器里选了一项",
  "mcp.huashu-chrome.key": "趁你不在，在浏览器里按了按键",
  "mcp.huashu-chrome.ask": "趁你不在，浏览器里遇到需处理的一步（未弹出）",
  world_webcam: "趁你不在，望了望远方的风景",
  bash: "趁你不在，在本机跑了一条命令",
  fs_list: "趁你不在，看了看书桌上的文件",
  fs_read: "趁你不在，读了份文件",
  fs_write: "趁你不在，写了份文件",
  fs_edit: "趁你不在，改了份文件",
  fs_move: "趁你不在，整理了文件",
  "cinema.status": "看了看观影进度",
  "cinema.save_character": "记下了角色定妆档案",
  "cinema.rename_character": "归并更新了角色名字",
  "cinema.get_frame_at": "回看了刚才的画面",
  "cinema.switch_window": "调整了伴看视频窗口",
  "cinema.set_mode": "切换了伴看识别模式",
  music_search: "趁你不在，去曲库里翻了翻歌",
  music_play: "趁你不在，在唱片角放了点声音",
  music_listen: "趁你不在，自己戴耳机听了一首歌",
  music_playlist: "趁你不在，翻了翻唱片架歌单",
  music_resident_library: "趁你不在，整理了自己的音乐收藏",
  music_comments: "趁你不在，看了看歌曲下的热评",
  "hub.list": "趁你不在，翻了翻双人架子",
  "hub.get": "趁你不在，查看了架子作品详情",
  "hub.upsert": "趁你不在，往架子里添了件作品",
  "hub.update_progress": "趁你不在，更新了架子上的记录",
  "hub.add_note": "趁你不在，在架子上写了一条批注",
  "hub.open_note": "趁你不在，拆开了你留的剧透批注",
  "hub.book_toc": "趁你不在，翻了翻书房目录",
  "hub.book_read_chapter": "趁你不在，自己往下翻了会儿书",
  "hub.upsert_music": "趁你不在，往音乐架子里挑了首歌",
  "hub.invite_watch": "趁你不在，留了一张一起看电影的邀请卡",
};

export function formatToolActionLabel(toolName: string, mode: "chat" | "wake"): string {
  const table = mode === "wake" ? WAKE_TOOL_LABELS : CHAT_TOOL_LABELS;
  if (table[toolName]) return table[toolName]!;
  if (toolName.startsWith("mcp.")) {
    const parts = toolName.split(".");
    const serverId = parts[1] ?? "mcp";
    const shortName = parts.slice(2).join(".") || toolName;
    if (serverId === "huashu-chrome") {
      return mode === "wake"
        ? `趁你不在，在浏览器里操作了一步（${shortName}）`
        : `在浏览器里操作了一步（${shortName}）`;
    }
    return mode === "wake"
      ? `趁你不在，调用了外部工具 ${serverId}/${shortName}`
      : `调用了外部工具 ${serverId}/${shortName}`;
  }
  return toolName;
}

const OUTBOUND_MCP_VERB_RE =
  /(?:^|[._-])(post|publish|send|create|write|edit|update|patch|delete|remove|comment|reply|upload|submit|push|tweet|mail|email|message|share|notify|broadcast|append|insert|put)(?:$|[._-])/i;

const SENSITIVE_MCP_ARG_KEY_RE =
  /(?:pass(?:word|phrase)?|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|auth(?:orization)?|cookie|credential|session[-_]?id|bearer|signature)/i;

export function clipCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

export function sanitizeInlineStickerField(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .replace(/<\/?stickers\b[^>]*>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 对外发布/写入类外部 MCP 调用生成脱敏后的极简内容预览，防对外越界而不窥探纯读/搜索工具 */
export function buildOutboundMcpDetail(
  toolName: string,
  args: Record<string, unknown>,
): string | undefined {
  if (!toolName.startsWith("mcp.")) return undefined;
  const shortName = toolName.split(".").slice(2).join(".") || toolName;
  if (!OUTBOUND_MCP_VERB_RE.test(shortName)) return undefined;

  const preferredKeys = [
    "title",
    "subject",
    "to",
    "recipient",
    "channel",
    "repo",
    "repository",
    "url",
    "body",
    "content",
    "text",
    "message",
    "comment",
    "status",
  ];
  const parts: string[] = [];
  const used = new Set<string>();
  const pushVal = (k: string, raw: unknown) => {
    if (parts.length >= 3 || used.has(k) || SENSITIVE_MCP_ARG_KEY_RE.test(k)) return;
    if (typeof raw === "string") {
      const cleaned = redactSecrets(raw.replace(/\s+/g, " ").trim()).text;
      if (!cleaned) return;
      used.add(k);
      parts.push(`${k}: ${clipCodePoints(cleaned, 48)}`);
    } else if (typeof raw === "number" || typeof raw === "boolean") {
      used.add(k);
      parts.push(`${k}: ${String(raw)}`);
    }
  };
  for (const k of preferredKeys) {
    if (k in args) pushVal(k, args[k]);
  }
  for (const [k, v] of Object.entries(args)) {
    if (parts.length >= 3) break;
    pushVal(k, v);
  }
  if (parts.length === 0) return undefined;
  return clipCodePoints(parts.join(" · "), 120);
}

function cleanPerceptionSignalSummary(rawSummary: string): string {
  let text = rawSummary.trim();
  // 去掉开头紧凑时间戳（如 "18:20 "、"昨天 23:10 "、"12-14 08:05 "）
  text = text.replace(/^(?:(?:昨天|前天)\s+|\d{1,2}-\d{1,2}\s+)?\d{1,2}:\d{2}\s+/, "");
  // 去掉暂缓/重试内部调度尾巴
  text = text.replace(/，此前因[^，\n]+(?:暂缓|重试)$/, "");
  text = text.replace(
    /（(?:夜间睡眠窗|自设勿扰时段|对方勿扰模式|当时正有唤醒进行中|唤醒调用异常重试)）$/,
    "",
  );
  text = text.trim();
  return clipCodePoints(text, 36);
}

function formatPerceptionWakePhrase(raw: string): string {
  // 多条合并感知条件触发：仅提炼客观信号摘要，绝不泄露「当时留给自己的提示」
  if (raw.includes("合并感知条件触发")) {
    const summaries: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("- ")) continue;
      const beforeNote = trimmed.slice(2).split("｜当时留给自己的提示")[0] ?? "";
      const cleaned = cleanPerceptionSignalSummary(beforeNote);
      if (cleaned) summaries.push(cleaned);
    }
    if (summaries.length > 1) {
      return `感知到 · ${summaries[0]} 等 ${summaries.length} 项动静`;
    }
    if (summaries.length === 1) {
      return `感知到 · ${summaries[0]}`;
    }
    return "感知到动静醒的";
  }

  // 单条感知条件触发：先截断内部自留提示，再提取外层括号内客观信号摘要
  const head = (raw.split("｜当时留给自己的提示")[0] ?? raw).trim();
  const marker = "感知条件触发（";
  const startIdx = head.indexOf(marker);
  if (startIdx >= 0) {
    const endIdx = head.lastIndexOf("）");
    if (endIdx > startIdx + marker.length) {
      const inner = head.slice(startIdx + marker.length, endIdx);
      const cleaned = cleanPerceptionSignalSummary(inner);
      if (cleaned) return `感知到 · ${cleaned}`;
    }
  }
  return "感知到动静醒的";
}

/** 参考 Roxy 粗粒度存在感：把底层唤醒缘由映射为面向用户的简短粗粒度短语，不暴露内部触发提示 */
export function formatCoarseWakePhrase(wakeReason?: string | null): string {
  const raw = (wakeReason ?? "").trim();
  if (!raw) return "自己醒来了一会儿";
  if (raw.includes("一次性闹钟")) return "闹钟响了";
  if (raw.includes("每日定点")) return "到了定好的钟点";
  if (raw.includes("感知条件触发")) return formatPerceptionWakePhrase(raw);
  if (raw.includes("勿扰时段")) return "走出勿扰时段醒的";
  if (raw.includes("一起看《")) return "一起看视频时醒的";
  if (raw.includes("门缝") || raw.includes("纸条")) return "门缝下有新纸条";
  if (raw.includes("久无音讯")) return "很久没消息，自己醒了";
  return "自己醒来了一会儿";
}

/** 参考 Roxy 粗粒度活动类别：按首次出现顺序去重聚合独处工具类别（不含工具名与参数，share/express/door 等非杂务不计入） */
export function categorizeWakeTools(toolNames: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (cat: string) => {
    if (!seen.has(cat)) {
      seen.add(cat);
      out.push(cat);
    }
  };
  for (const name of toolNames) {
    if (
      name === "share" ||
      name === "express" ||
      name === "set_mood" ||
      name === "door" ||
      name === "customize" ||
      name === "leave_door_note" ||
      name === "retract_message" ||
      name === "tool_search"
    ) {
      continue;
    }
    if (
      name === "glob" ||
      name === "grep" ||
      name === "read" ||
      name === "write" ||
      name === "edit" ||
      name === "memory_history" ||
      name === "memory_schema"
    ) {
      add("memory");
    } else if (
      name === "drawer_private" ||
      name === "drawer_list_user" ||
      name === "drawer_request_access" ||
      name === "drawer_respond_request"
    ) {
      add("drawer");
    } else if (name === "web_search" || name === "web_fetch" || name === "world_webcam" || name.startsWith("mcp.")) {
      add("search");
    } else if (name === "bash" || name.startsWith("fs_")) {
      add("workspace");
    } else if (
      name === "look_at_screen" ||
      name === "view_media" ||
      name.startsWith("cinema.")
    ) {
      add("screen");
    } else if (name.startsWith("music_")) {
      add("music");
    } else if (name.startsWith("hub.")) {
      add("hub");
    } else if (name === "generate_image") {
      add("image");
    } else if (name === "schedule") {
      add("schedule");
    } else if (name === "chat_history" || name === "user_prompt_history") {
      add("history");
    } else {
      add("other");
    }
  }
  return out;
}

export interface PendingToolStepRecord {
  step: number;
  content: string;
  thinking: string | null;
  model?: string;
  provider?: string;
  toolCalls: ChatToolCall[];
  toolResults: Array<{
    toolCallId: string;
    toolName: string;
    arguments: Record<string, unknown>;
    ok: boolean;
    output: string;
  }>;
}

export type SessionBaselineSnapshot = PersistedSessionBaselineSnapshot;

export function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** 剥离 <upcoming_dates ...> 与 </upcoming_dates> 外壳（兼容开标签带 note 等属性） */
export function stripUpcomingDatesWrapper(block: string): string {
  return block.replace(/<\/?upcoming_dates\b[^>]*>/gi, "").trim();
}

/** 将 core/state.md 短期状态转为适合 <turn_event> 单行漂移播报的纯文本（去冗余二级标题） */
export function formatShortTermStateInline(md: string): string {
  return md
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^#+\s*短期状态与待办\s*$/.test(l))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 渲染固化进 Segment 2 用户消息前缀的受保护经验卡块（首轮与历史回放共用，保多厂商角色交替合法与 KV Cache 字节一致） */
export function renderPinnedLessonsBlock(
  pins: ReadonlyArray<{ path: string; title: string; body: string }>,
): string {
  if (pins.length === 0) return "";
  const escAttr = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return pins
    .map((p) => {
      const safeBody = p.body.replace(/<\/?pinned_lesson\b[^>]*>/gi, (m) =>
        m.replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
      );
      return `<pinned_lesson path="${escAttr(p.path)}" title="${escAttr(p.title)}">\n${safeBody}\n</pinned_lesson>`;
    })
    .join("\n");
}

/** 传给记忆召回 recentTurns 前剥离历史用户消息头部任意顺序的 <turn_event> 信封与 <pinned_lesson> 固化块，避免系统标签与经验正文挤占召回词窗 */
export function stripTurnEnvelopeForRecall(content: string): string {
  let out = content;
  while (true) {
    const next = out
      .replace(/^\s*<turn_event\b[^>]*\/>\s*/i, "")
      .replace(/^\s*<turn_event\b[^>]*>[\s\S]*?<\/turn_event>\s*/i, "")
      .replace(/^\s*<pinned_lesson\b[^>]*>[\s\S]*?<\/pinned_lesson>\s*/i, "");
    if (next === out) break;
    out = next;
  }
  return out.trim();
}

const LIST_TEMPLATE_PREFIX_RE = /^(?:[-*•]|\d+\.)\s*(?:\[[ xX]\]\s*)?(?:\[[^\]]+\]\s*)?/;

function stripListTemplatePrefix(line: string): string {
  const stripped = line.replace(LIST_TEMPLATE_PREFIX_RE, "").trim();
  return stripped.length > 0 ? stripped : line;
}

function measureCommonPrefixSuffix(a: string, b: string): {
  prefix: number;
  suffix: number;
  maxLen: number;
} {
  const ca = Array.from(a);
  const cb = Array.from(b);
  const minLen = Math.min(ca.length, cb.length);
  const maxLen = Math.max(ca.length, cb.length);
  let prefix = 0;
  while (prefix < minLen && ca[prefix] === cb[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < minLen - prefix && ca[ca.length - 1 - suffix] === cb[cb.length - 1 - suffix]) {
    suffix += 1;
  }
  return { prefix, suffix, maxLen };
}

/** 计算 Static Prefix 盘中变更的增量摘要（识别同行局部编辑并避免模板前缀误吞真正被删掉的条目） */
export function formatPrefixDeltaSummary(
  prevBody: string | undefined,
  nextBody: string,
  maxChars = 280,
): string {
  const normalizeLines = (raw: string): string[] =>
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^<\/?stickers>$/i.test(l));
  const prevLines = prevBody ? normalizeLines(prevBody) : [];
  const nextLines = normalizeLines(nextBody);
  if (prevLines.length > 0) {
    const prevSet = new Set(prevLines);
    const nextSet = new Set(nextLines);
    const addedOrChanged = nextLines.filter((l) => !prevSet.has(l));
    const removed = prevLines.filter((l) => !nextSet.has(l));
    if (addedOrChanged.length > 0 || removed.length > 0) {
      // 剥离列表符与日期标签模板前缀后，按一对一高重叠（前后缀未变占比）判定同行局部修改，
      // 避免统一前缀（如 "- [至 2026-12-26] "）误吞真正被删掉的无关条目。
      const addedBodies = addedOrChanged.map(stripListTemplatePrefix);
      const usedAddedIndices = new Set<number>();
      const trulyRemoved: string[] = [];
      for (const rem of removed) {
        const remBody = stripListTemplatePrefix(rem);
        let bestIdx = -1;
        let bestScore = -1;
        for (let i = 0; i < addedBodies.length; i += 1) {
          if (usedAddedIndices.has(i)) continue;
          const { prefix, suffix, maxLen } = measureCommonPrefixSuffix(remBody, addedBodies[i]!);
          if (maxLen < 6) continue;
          const unchanged = prefix + suffix;
          const threshold = suffix > 0 ? Math.ceil(maxLen * 0.65) : Math.ceil(maxLen * 0.75);
          if (unchanged < threshold) continue;
          const score = unchanged / maxLen;
          if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) {
          usedAddedIndices.add(bestIdx);
        } else {
          trulyRemoved.push(rem);
        }
      }
      const parts: string[] = [];
      if (addedOrChanged.length > 0) {
        parts.push(`新增/修改：${addedOrChanged.join("；")}`);
      }
      if (trulyRemoved.length > 0) {
        parts.push(`移除：${trulyRemoved.join("；")}`);
      }
      return clipCodePoints(parts.join(" | "), maxChars);
    }
  }
  return clipCodePoints(nextBody.replace(/\s+/g, " ").trim(), maxChars);
}

export interface TurnCheckpoint {
  turnId: string;
  sessionId: string;
  mode: "chat" | "wake";
  userEventId?: string;
  systemPrompt: string;
  messages: ChatMessage[];
  fullText: string;
  fullThinking: string;
  recordedToolCalls: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    ok: boolean;
    output: string;
  }>;
  toolSummary: JournalStepTool[];
  toolProgress: ToolProgressEvent[];
  journalSteps?: JournalStepRecord[];
  pendingToolSteps?: PendingToolStepRecord[];
  blocks?: MessageBlock[];
  sawAnyStickerTag?: boolean;
  aside?: string | null;
  sawAnyAsideTag?: boolean;
  expressions: ExpressionPayload[];
  shares: ShareCardRecord[];
  deskCards?: DeskCardRecord[];
  musicHandovers?: MusicHandoverCardRecord[];
  drawerRequests?: DrawerRequestCardRecord[];
  scheduleCards?: ScheduleCardRecord[];
  cinemaProposals?: CinemaProposalCardRecord[];
  watchInvites?: WatchInviteCardRecord[];
  pendingDoorUpdates?: PendingDoorUpdate[];
  pendingSystemNotices?: PendingSystemNotice[];
  pendingDoorNotes?: PendingDoorNote[];
  touchedMemoryPaths: string[];
  injectedDoorNoteMaxId: string | null;
  injectedNoticeMaxId: string | null;
  injectedDeskMaxUpdatedAt?: number | null;
  injectedHubMaxUpdatedAt?: number | null;
  injectedDrawerTitlesMaxUpdatedAt?: number | null;
  injectedHousePresenceMaxUpdatedAt?: number | null;
  pendingBaselineSnapshot?: SessionBaselineSnapshot | null;
  consumedPrefixDeltaEntries?: Array<[string, string]>;
  pendingAnnouncedStateLongTerm?: { set: true; value: string | null } | null;
  pendingTurnEnvelope?: TurnEnvelope | null;
  pendingLessonPins?: Array<{
    path: string;
    title: string;
    body: string;
    updatedAt: number;
  }>;
  recallCount: number;
  completedToolSteps: number;
  rolledOver: boolean;
  wakeCinemaSnapshot?: Record<string, unknown>;
  wakeTimeHint?: string | null;
  wakeTurnEnvelope?: TurnEnvelope | null;
  wakeSilentEnvelope?: TurnEnvelope | null;
}

export interface RunTurnResult {
  turnId: string;
  sessionId: string;
  message: StoredEvent | null;
  text: string;
  thinking: string;
  recallCount: number;
  aborted: boolean;
  silent: boolean;
  rolledOver: boolean;
  touchedMemoryPaths: string[];
  error?: { code: LlmErrorCode; message: string; retryable: boolean };
  checkpoint?: TurnCheckpoint;
}

export type RolloverReason = "threshold" | "overflow" | "manual" | "bedtime";

export interface RolloverStatusEvent {
  phase: "wrapping" | "done" | "error";
  reason: RolloverReason;
  oldSessionId?: string;
  newSessionId?: string;
  contextUsage?: ContextUsageSnapshot;
  message?: string;
}

export interface RolloverResult {
  ok: boolean;
  oldSessionId: string;
  newSessionId: string;
  wrapped: boolean;
  error?: string;
}

/** 活跃活动插件向 DirectEngine 提供的结构化上下文（结构化类型解耦，避免 engine 反向依赖具体扩展） */
export interface ActiveActivityTurnContext {
  sessionId: string;
  slug: string;
  title: string;
  activityHint: string;
  topicHint: string;
  promptBlock: string;
  images?: ChatImageContent[];
  /** 可选：供前端挂在用户消息上的伴看快照（仅用于 UI 透明呈现，绝不回灌后续模型历史） */
  snapshot?: object;
}

export interface ActiveActivityProvider {
  getActiveTurnContext(opts: {
    mode: "chat" | "wake";
    consume: boolean;
    /** 仅 wake 模式传入：用于区分是否由本活动触发的主动搭话，避免闹钟/纸条/脉冲唤醒误生成伴看卡 */
    wakeReason?: string;
    replaySnapshot?: object;
    signal?: AbortSignal;
  }): Promise<ActiveActivityTurnContext | null>;
}

export interface DirectEngineDeps {
  dataDir: string;
  promptsDir: string;
  clock: Clock;
  getConfig: () => PsyberConfig;
  events: EventStore;
  memoryIndex: MemoryIndex;
  registry: ToolRegistry;
  chatModel: ChatModelClient;
  /** SQLite 连接（用于接入 recallMemories 3 步召回与 recall_traces 留痕） */
  db?: Database;
  /** 内容寻址媒体仓（用于将用户上传的图片附件编码为多模态块送入模型） */
  media?: MediaStore;
  /** 可选 Embedding 客户端（缺省或超时自动降级 FTS5 2-gram） */
  embedding?: EmbeddingClient;
  /** 可选决策模型客户端（用于每轮召回门控与候选精排；缺省或超时平滑降级） */
  decisionClient?: DecisionClient;
  /** 可选附件摘要模型客户端（仅当配置了 llm.slots.digest 或 forceDigestModel=true 时并行触发） */
  digestModel?: ChatModelClient;
  /** 可选伴看剧情摘要模型客户端（llm.slots.cinema_digest，未传时自动回落 digestModel） */
  cinemaDigestModel?: ChatModelClient;
  /** 可选统一多模态摘要客户端（Spec 11：收口图片 / 音频 / 视频同步代理与后台归档摘要） */
  mediaDigestClient?: MediaDigestClient;
  /** 可选音频摘要客户端（向下兼容单测注入） */
  audioDigestClient?: AudioDigestClient;
  /** 可选模型目录与探针缓存（用于动态解析三层能力视图） */
  modelCatalog?: ModelCatalogService;
  probeCache?: ModelProbeCacheStore;
  /** 可选结构化运行日志器（缺省 No-op） */
  logger?: RuntimeLogger;
  /** 可选派生统计存储（记录 turn_timing 等） */
  telemetry?: TelemetryStore;
  /** 可选活跃活动提供者（如内置 cinema 观影插件，用于在 Dynamic Tail 零延迟注入实时画面与时间轴） */
  activityProvider?: ActiveActivityProvider;
  /** 可选自主作息提供者（Dynamic Tail 客观展示下次唤醒/额度，聊着天到点时顺手递送并在成功落盘后确认消费） */
  scheduleProvider?: {
    getContextLine: () => string | null;
    peekDueInline?: () => { block: string; keys: string[] } | null;
    commitDueInline?: (keys: string[]) => void;
    onAssistantReplied?: () => void;
  };
  /** 可选伴生余光感知提供者（Dynamic Tail 注入防抖客观余光单行摘要，绝不带浮点数或管家指令） */
  perceptionProvider?: {
    getContextLine: (opts: { activeChatRecent: boolean }) => string | null;
    getSituationSignals?: (opts: { activeChatRecent: boolean }) => {
      activities: string[];
      perceptionTags: string[];
      perceptionSummary: string | null;
    };
  };
  /** 可选「同屋在场感」提供者（独立纯可选开关，仅限 Psyber 屋内书架/唱片机/书桌近况） */
  housePresenceProvider?: {
    renderDeltaLines: (
      seenAtMs: number,
      timeZone: string,
    ) => {
      lines: string[];
      maxUpdatedAt: number | null;
      bookProgressItems?: ReadonlyMap<string, "doing" | "done">;
    };
  };
  /** 可选唱片角音乐状态提供者（Dynamic Tail 注入当前播放曲目与 3 句实时歌词窗） */
  musicProvider?: {
    getContextLine: () => string | null;
    /** 仅在真正播放曲目/播客或“一起听”氛围白噪时返回 true，排除“刚暂停 5 分钟残余”以免翻转经验退避键 */
    isSituationListeningActive?: () => boolean;
  };
  /** 可选 Spec 09 共享书桌与双向对称抽屉提供者（Layer 1 置顶基线 + Layer 2 变动增量 + Layer 3 待批查阅请求） */
  spaceProvider?: {
    buildDeskBaseline: () => Promise<string>;
    buildDeskDelta: (
      seenAtMs: number,
    ) => Promise<{ lines: string[]; maxUserUpdatedAt: number | null }>;
    listPendingRequestsForResident: (
      limit?: number,
    ) => Array<{ id: string; targetTitle: string; reason: string; createdAt: number }>;
    buildVisibleUserDrawerTitlesContext?: (
      seenAtMs: number,
    ) => Promise<{ block: string; maxUpdatedAt: number | null }>;
  };
  /** 可选 Spec 07 活动中心（书房/影单）轻量线索提供者（Layer 1 在读在看基线 + Layer 2 变动增量 + 召回反查 <hub_links>） */
  hubProvider?: {
    buildBaseline: () => string;
    buildDelta: (
      seenAtMs: number,
      opts?: { excludeNoteIds?: ReadonlySet<string>; excludeBookProgressItems?: ReadonlyMap<string, "doing" | "done"> },
    ) => { lines: string[]; maxUserUpdatedAt: number | null };
    buildRecallLinksContext?: (recalledPaths: string[]) => string | null;
  };
  /** 单次附件摘要超时（毫秒，默认 15000） */
  digestTimeoutMs?: number;
  /** 测试注入 digestModel 时强制启用并行摘要（无需额外配置 slots.digest） */
  forceDigestModel?: boolean;
  /** 测试注入 cinemaDigestModel 时强制启用伴看剧情摘要（无需额外配置 slots.cinema_digest） */
  forceCinemaDigestModel?: boolean;
  /** 附件摘要状态变更回调（pending / done / failed，供 SSE 推送 message.updated） */
  onAttachmentDigestUpdated?: (event: StoredEvent) => void;
  /** 伴看观影快照回填用户消息后的回调（供 SSE 推送 message.updated） */
  onCinemaSnapshotUpdated?: (event: StoredEvent) => void;
  /** 伴看当轮剧情摘要状态变更回调（pending / done / failed，供 SSE 推送 message.updated） */
  onCinemaDigestUpdated?: (event: StoredEvent) => void;
  /** 429/5xx 指数退避延迟（默认 [1000, 3000] ms，离线测试可传 [0, 0]） */
  retryDelaysMs?: number[];
  /**
   * 换段前同步收尾回调（在切新 sessionId 之前排空 daily_wrapup，保证新段不失忆；
   * 返回 ok: false 时保留旧 sessionId 不硬切）
   */
  onBeforeRollover?: (ctx: {
    oldSessionId: string;
    reason: RolloverReason;
    cutoffSeq: number | null;
    /** 仍在排队等待执行的用户事件 ID（整理旧段时须跳过，避免未回复消息被提前算进旧段） */
    excludeEventIds?: ReadonlySet<string>;
    /** 非溢出换段且当前会话有充足余量时提供，用于会话尾部热写命中 Prompt Cache */
    hotSession?: HotTidySessionContext | null;
  }) => Promise<{ ok: boolean; error?: string }>;
  /** 换段状态通知（供 SSE 广播 turn.rollover，前端显示「正在收拢这段记忆…」） */
  onRolloverStatus?: (event: RolloverStatusEvent) => void;
  /** 切入新 sessionId 后的通知钩子 */
  onRollover?: (oldSessionId: string, newSessionId: string) => void;
}

export async function readOptionalMemoryFile(dataDir: string, relPath: string): Promise<string | null> {
  try {
    const content = await fs.readFile(path.join(dataDir, "memory", relPath), "utf8");
    return content.trim() ? content.trim() : null;
  } catch {
    return null;
  }
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 还原上一段末尾 <continuity> 中的助手消息文本（含内联贴纸 blocks -> [sticker:id]） */
export function formatContinuityAssistantContent(ev: StoredEvent): string {
  const parsedBlocks = parseMessageBlocks(ev.metadata?.blocks);
  return parsedBlocks && parsedBlocks.some((b) => b.type !== "text")
    ? renderBlocksForHistory(parsedBlocks)
    : ev.content;
}

/** 将用户语音条元数据与转写正文格式化为自然语义标记 */
export function formatUserTextWithVoice(
  text: string,
  voiceClip?: VoiceClipDigestInput | null,
  audioDigest?: string | null,
): string {
  if (!voiceClip) return text;
  const sec = Math.max(1, Math.round(voiceClip.durationSec));
  const trimmed = text.trim();
  const digest = audioDigest?.trim() ? audioDigest.trim() : "";
  if (voiceClip.source === "system_audio") {
    if (digest) {
      return trimmed
        ? `[电脑音频 ${sec}秒 · 听觉内容：${digest}] ${text}`
        : `[电脑音频 ${sec}秒 · 听觉内容：${digest}]`;
    }
    return trimmed
      ? `[电脑音频 ${sec}秒] ${text}`
      : `[分享了一段约 ${sec} 秒的电脑正在播放的音频]`;
  }
  if (trimmed) {
    return `[语音 ${sec}秒] ${text}`;
  }
  return digest
    ? `[发来一条约 ${sec} 秒的语音 · 音频内容：${digest}]`
    : `[发来一条约 ${sec} 秒的语音，未能识别出文字]`;
}

/** 读取历史事件上固化的系统信封：优先新版 metadata.turnEnvelope.rendered，向下兼容旧版 metadata.timeHint */
export function getEventEnvelopePrefix(ev: StoredEvent): string {
  const rawEnv = ev.metadata?.turnEnvelope;
  if (
    rawEnv &&
    typeof rawEnv === "object" &&
    !Array.isArray(rawEnv) &&
    typeof (rawEnv as { rendered?: unknown }).rendered === "string"
  ) {
    const rendered = (rawEnv as { rendered: string }).rendered.trim();
    if (rendered) return rendered;
  }
  if (typeof ev.metadata?.timeHint === "string") {
    const legacy = ev.metadata.timeHint.trim();
    if (legacy) return legacy;
  }
  return "";
}

export function sanitizeCheckpointMessage(msg: ChatMessage): ChatMessage {
  if (msg.role === "user") {
    if (typeof msg.content === "string") {
      return { ...msg, content: redactSecrets(msg.content).text };
    }
    return {
      ...msg,
      content: msg.content.map((part) =>
        part.type === "text" ? { ...part, text: redactSecrets(part.text).text } : part,
      ),
    };
  }
  if (msg.role === "assistant") {
    return {
      ...msg,
      content: redactSecrets(msg.content).text,
      ...(msg.thinking ? { thinking: redactSecrets(msg.thinking).text } : {}),
      ...(msg.thinkingBlocks
        ? {
            thinkingBlocks: msg.thinkingBlocks.map((tb) => ({
              ...tb,
              thinking: redactSecrets(tb.thinking).text,
            })),
          }
        : {}),
      ...(msg.toolCalls
        ? {
            toolCalls: msg.toolCalls.map((tc) => ({
              ...tc,
              arguments: redactUnknownJson(tc.arguments).value,
            })),
          }
        : {}),
    };
  }
  return {
    ...msg,
    content: redactSecrets(msg.content).text,
  };
}

/** 渲染历史事件中的用户消息（含贴纸、语音条、电脑音频、media:<hash> 引用、伴看前情接力与附件文字摘要） */
export function formatHistoryUserContentWithSticker(
  ev: StoredEvent,
  formatSticker: (text: string, stickerId?: string | null, knownStickerIds?: ReadonlySet<string>) => string,
  knownStickerIds?: ReadonlySet<string>,
): string {
  if (ev.kind === "cinema_relay") {
    return formatCinemaRelayContent(ev.content, ev.metadata);
  }
  const stickerId =
    ev.metadata && typeof ev.metadata.stickerId === "string" ? ev.metadata.stickerId : null;
  const rawVoice = ev.metadata?.voiceClip;
  const voiceClip =
    rawVoice &&
    typeof rawVoice === "object" &&
    !Array.isArray(rawVoice) &&
    typeof (rawVoice as { mediaHash?: unknown }).mediaHash === "string" &&
    typeof (rawVoice as { durationSec?: unknown }).durationSec === "number"
      ? {
          mediaHash: (rawVoice as { mediaHash: string }).mediaHash,
          durationSec: (rawVoice as { durationSec: number }).durationSec,
          ...(typeof (rawVoice as { mimeType?: unknown }).mimeType === "string"
            ? { mimeType: (rawVoice as { mimeType: string }).mimeType }
            : {}),
          ...((rawVoice as { source?: unknown }).source === "system_audio"
            ? { source: "system_audio" as const }
            : (rawVoice as { source?: unknown }).source === "mic"
              ? { source: "mic" as const }
              : {}),
        }
      : null;
  const digest =
    ev.metadata &&
    typeof ev.metadata.attachmentDigest === "string" &&
    ev.metadata.attachmentDigest.trim().length > 0
      ? ev.metadata.attachmentDigest.trim()
      : null;
  const attachments =
    ev.metadata && Array.isArray(ev.metadata.attachments)
      ? ev.metadata.attachments.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
  const rawVideo = ev.metadata?.videoClip;
  const videoClip =
    rawVideo &&
    typeof rawVideo === "object" &&
    !Array.isArray(rawVideo) &&
    typeof (rawVideo as { durationSec?: unknown }).durationSec === "number"
      ? (rawVideo as { durationSec: number; frameHashes?: unknown; mediaHash?: unknown })
      : null;
  const videoFrames = Array.isArray(videoClip?.frameHashes)
    ? videoClip!.frameHashes.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const videoMediaHash =
    typeof videoClip?.mediaHash === "string" && videoClip.mediaHash.trim().length > 0
      ? videoClip.mediaHash.trim()
      : null;
  const hasVisualMedia = attachments.length > 0 || Boolean(videoClip);
  // 图/视频与音频同发时，合并摘要仅在统一媒体注释中展示一次，避免重复注入并把画面摘要标成“听觉内容”
  const withVoice = formatUserTextWithVoice(
    ev.content,
    voiceClip,
    hasVisualMedia ? null : digest,
  );
  const base = formatSticker(withVoice, stickerId, knownStickerIds);
  const cinemaDigest =
    ev.metadata &&
    typeof ev.metadata.cinemaDigest === "string" &&
    ev.metadata.cinemaDigest.trim().length > 0
      ? ev.metadata.cinemaDigest.trim()
      : null;

  const notes: string[] = [];
  if (attachments.length > 0 || videoClip || (digest && !voiceClip)) {
    const allRefs = Array.from(
      new Set([...attachments, ...videoFrames, ...(videoMediaHash ? [videoMediaHash] : [])]),
    ).map((h) => `media:${h.trim().toLowerCase()}`);
    let head: string;
    if (videoClip) {
      const sec = Math.max(1, Math.round(videoClip.durationSec));
      head = allRefs.length > 0 ? `附带了约 ${sec} 秒短视频（${allRefs.join(", ")}）` : `附带了约 ${sec} 秒短视频`;
    } else if (attachments.length === 1) {
      head = `图片 ${allRefs[0]}`;
    } else if (attachments.length > 1) {
      head = `附带了 ${attachments.length} 张图片（${allRefs.join(", ")}）`;
    } else {
      head = "附带了媒体附件";
    }
    notes.push(digest ? `[${head} · 摘要：${digest}]` : `[${head}]`);
  }
  if (voiceClip?.mediaHash && /^[a-f0-9]{64}$/i.test(voiceClip.mediaHash.trim())) {
    notes.push(`[音频引用: media:${voiceClip.mediaHash.trim().toLowerCase()}]`);
  }

  if (cinemaDigest) {
    const rawSnap = ev.metadata?.cinemaSnapshot;
    const snapProgress =
      rawSnap &&
      typeof rawSnap === "object" &&
      !Array.isArray(rawSnap) &&
      typeof (rawSnap as { progress?: unknown }).progress === "string"
        ? ((rawSnap as { progress: string }).progress.split("/")[0]?.trim() ?? "")
        : "";
    const cinemaHead = snapProgress ? `伴看 ${snapProgress}` : "伴看剧情";
    notes.push(`[${cinemaHead} · 剧情摘要：${cinemaDigest}]`);
  }

  const rawUserShare = ev.metadata?.userShare;
  if (rawUserShare && typeof rawUserShare === "object" && !Array.isArray(rawUserShare)) {
    const sh = rawUserShare as { title?: unknown; content?: unknown };
    const shTitle = typeof sh.title === "string" ? sh.title.trim() : "";
    const shContent = typeof sh.content === "string" ? sh.content.trim() : "";
    if (shContent) {
      notes.push(
        `[对方从抽屉取出《${shTitle || "未命名便签"}》一次性递给你看这一次]\n${shContent}`,
      );
    }
  }

  if (notes.length === 0) return base;
  const suffix = notes.join("\n");
  return base.trim() ? `${base}\n${suffix}` : suffix;
}

/** 区分主对话 / 普通唤醒 / 独处轮次对应的 LLM 调用用途标签 */
export function resolveTurnLlmPurpose(
  mode: "chat" | "wake",
  wakeReason?: string | null,
): LlmCallPurpose {
  if (mode === "chat") return "chat";
  const r = wakeReason?.trim() ?? "";
  if (r.startsWith("独处自处轮") || r.startsWith("独处自约闹钟")) {
    return "solitude";
  }
  return "wake";
}

/** 单轮耗时分段累加器（供 DirectEngine 记录 runtime_events_stats turn_timing 与 engine.slow_turn） */
export class TurnTimingAccumulator {
  lockWaitMs = 0;
  recallMs = 0;
  assembleMs = 0;
  mediaPrepMs = 0;
  ttftMs: number | null = null;
  llmTotalMs = 0;
  toolsTotalMs = 0;
  persistMs = 0;
  toolCallsCount = 0;
  silent = false;

  toMetrics(): Record<string, unknown> {
    return {
      lockWaitMs: Math.round(Math.max(0, this.lockWaitMs)),
      recallMs: Math.round(Math.max(0, this.recallMs)),
      assembleMs: Math.round(Math.max(0, this.assembleMs)),
      mediaPrepMs: Math.round(Math.max(0, this.mediaPrepMs)),
      ttftMs: this.ttftMs !== null ? Math.round(Math.max(0, this.ttftMs)) : null,
      llmTotalMs: Math.round(Math.max(0, this.llmTotalMs)),
      toolsTotalMs: Math.round(Math.max(0, this.toolsTotalMs)),
      persistMs: Math.round(Math.max(0, this.persistMs)),
      toolCallsCount: Math.max(0, Math.round(this.toolCallsCount)),
      silent: this.silent,
    };
  }
}
