import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import type { Clock, TurnEnvelope } from "../core/clock.ts";
import {
  buildTurnEnvelope,
  localDateTime,
  localDay,
  localWeekday,
  vagueMomentWhen,
  vagueWhen,
} from "../core/clock.ts";
import { detectServiceDevice, type DoorState, type PsyberConfig } from "../core/config.ts";
import { foldHistoricalToolResult } from "./tool_result_folding.ts";
import { commitMemoryPaths } from "../core/git.ts";
import type { MediaStore } from "../core/media.ts";
import { AsyncMutex } from "../core/mutex.ts";
import { readPrompt, renderPromptVariables, stripFrontmatter } from "../core/prompts.ts";
import { redactSecrets, redactUnknownJson } from "../core/redact.ts";
import { ulid } from "../core/ulid.ts";
import type { AudioDigestClient } from "../llm/audio_digest.ts";
import type {
  MediaModality,
  ModelProbeCacheStore,
  ResolvedModelCapabilities,
} from "../llm/capabilities.ts";
import type { ModelCatalogService } from "../llm/catalog.ts";
import {
  ThinkingBlockAccumulator,
  type ChatAudioContent,
  type ChatImageContent,
  type ChatMessage,
  type ChatModelClient,
  type ChatStopReason,
  type ChatToolCall,
  type ChatUserContent,
  type ChatVideoContent,
  type LlmErrorCode,
} from "../llm/client.ts";
import type { MediaDigestClient } from "../llm/media_digest.ts";
import {
  executeModalityRoute,
  synthesizeLegacyCapabilities,
} from "../llm/modality_router.ts";
import {
  resolveConfiguredSlotCapabilities,
  resolveEffectiveThinkingLevel,
} from "../llm/router.ts";
import { renderUpcomingDatesBlock } from "../memory/dates.ts";
import { splitStateMarkdown } from "../memory/frontmatter.ts";
import {
  parseSelfIdentity,
  readIdentityProfile,
  type IdentityProfile,
} from "../memory/genesis.ts";
import { buildContinuityBlock } from "../memory/gist.ts";
import type { MemoryIndex } from "../memory/index.ts";
import type { DecisionClient } from "../core/decision.ts";
import {
  cloneTurnRecallTraces,
  recallMemories,
  type EmbeddingClient,
  type RecalledLessonPin,
} from "../memory/recall.ts";
import { computeSituationTimeSlot } from "../memory/lesson_lifecycle.ts";
import {
  normalizeLessonActivity,
  type LessonMood,
  type LessonSituation,
  type RecallSituationContext,
} from "../memory/lesson_slots.ts";
import { isAmbientWorkday, loadCalendarOverridesSync } from "../perception/ambient.ts";
import { renderCircadianState } from "../mood/circadian.ts";
import type {
  ActiveSessionRecord,
  EventStore,
  PersistedSessionBaselineSnapshot,
  StoredEvent,
} from "../store/events.ts";
import type {
  CinemaProposalCardRecord,
  DeskCardRecord,
  DrawerRequestCardRecord,
  ExpressionPayload,
  MusicHandoverCardRecord,
  ScheduleCardRecord,
  WatchInviteCardRecord,
  PendingDoorNote,
  PendingDoorUpdate,
  PendingSystemNotice,
  ShareCardRecord,
  AskUserRequest,
  AskUserResult,
  ToolApprovalRequest,
  ToolApprovalResult,
  ToolExecutionContext,
  ToolRegistry,
} from "../tools/registry.ts";
import {
  AsideStreamFilter,
  compactMessageBlocks,
  couldBeAsideStartPrefix,
  MAX_INLINE_IMAGES_PER_TURN,
  MAX_STICKERS_PER_TURN,
  parseMessageBlocks,
  renderBlocksForHistory,
  renderBlocksPlainText,
  splitTrailingAside,
  StickerTagStreamParser,
  type MessageBlock,
  type StickerStreamPiece,
} from "../expression/express.ts";
import {
  DEFAULT_CINEMA_DIGEST_TIMEOUT_MS,
  digestCinemaTurnEvent,
  digestEventAttachments,
  formatCinemaRelayContent,
  generateAttachmentDigest,
  isCinemaDigestSlotConfigured,
  isDigestSlotConfigured,
  shouldDigestCinemaSnapshot,
  type CinemaDigestSnapshotInput,
  type VideoClipDigestInput,
  type VoiceClipDigestInput,
} from "./digest.ts";
import type { HotTidySessionContext } from "./tidy.ts";
import { STYLE_ANCHOR_MAX_CHARS } from "../memory/tools.ts";

const STATIC_PREFIX_PATHS = new Set([
  "core/self.md",
  "core/user.md",
  "core/boundaries.md",
  "core/mirror.md",
  "core/open.md",
  "core/state.md",
  "core/glossary.md",
]);

export const MAX_TOOL_STEPS = 24;
const DOOR_NOTE_HISTORY_PREFIX = "[我留在门缝下的纸条]";
const ROLLOVER_RATIO = 0.75;

function matchesPendingDoorNote(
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

function couldBeSilentWakePrefix(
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
const DEFAULT_RETRY_DELAYS_MS = [1000, 3000];
const STICKER_INJECT_LIMIT = 32;
const STICKER_INJECT_MAX_CHARS = 1200;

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
  drawer_read: "翻看了自己的抽屉",
  drawer_write: "往抽屉里写了一点东西",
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
  drawer_read: "趁你不在，翻看了自己的抽屉",
  drawer_write: "趁你不在，往抽屉里写了一点东西",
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

function clipCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

function sanitizeInlineStickerField(raw: string | null | undefined): string {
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
      name === "drawer_read" ||
      name === "drawer_write" ||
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

type SessionBaselineSnapshot = PersistedSessionBaselineSnapshot;

function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** 剥离 <upcoming_dates ...> 与 </upcoming_dates> 外壳（兼容开标签带 note 等属性） */
function stripUpcomingDatesWrapper(block: string): string {
  return block.replace(/<\/?upcoming_dates\b[^>]*>/gi, "").trim();
}

/** 将 core/state.md 短期状态转为适合 <turn_event> 单行漂移播报的纯文本（去冗余二级标题） */
function formatShortTermStateInline(md: string): string {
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

async function readOptionalMemoryFile(dataDir: string, relPath: string): Promise<string | null> {
  try {
    const content = await fs.readFile(path.join(dataDir, "memory", relPath), "utf8");
    return content.trim() ? content.trim() : null;
  } catch {
    return null;
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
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

/**
 * 极薄 Direct Engine（对齐 Spec 01 §2–§5）：
 * - 三明治上下文：Static Prefix（含新段首轮冻结的 <continuity>）会话级锁死 + Append-Only History（按当前 sessionId 完整回放并剥除历史 thinking）+ Dynamic Tail（原话置顶、语境置底，tool_result 绝不重复注入）
 * - 单轮多步工具循环内保留 thinking + signature，429/5xx 指数退避重试 2 次
 * - 接入 Ring 1 极简 3 步召回（recallMemories）并写入 recall_traces 与 turn.done.recallCount
 * - wake [SILENT] 前 16 字符暂缓推流
 * - 达 75% / CONTEXT_OVERFLOW / 手动换段时先同步收尾整理旧段，成功后再切新 session_id 并持久化活跃会话指针
 */
export class DirectEngine {
  private activeState: ActiveSessionRecord;
  private staticPrefixSnapshot: string | null = null;
  private sessionBaselineSnapshot: SessionBaselineSnapshot | null = null;
  private pendingInitialBaselinePersist: {
    sessionId: string;
    baseline: string;
    snapshot: SessionBaselineSnapshot;
  } | null = null;
  private lastAnnouncedStateLongTerm: string | null = null;
  private prefixDeltaStateLongTerm: string | null = null;
  private readonly lastAnnouncedPrefixBodies = new Map<string, string>();
  private injectedStickerIds = new Set<string>();
  private readonly prefixDelta = new Map<string, string>();
  /** 当前会话已渲染过的历史用户消息前缀锁（防异步 digest 晚到中途改写历史击穿 Prompt Cache） */
  private readonly historyUserContentCache = new Map<string, string>();
  /** 当前会话已渲染过的历史工具返回前缀锁（防盘中热改折叠配置中途改写历史击穿 Prompt Cache） */
  private readonly historyToolResultCache = new Map<string, string>();
  /** 未编辑用户消息的召回结果缓存（API 报错重试 / reroll 复用，避免重复调用 Embedding/Decision） */
  private readonly turnRecallCache = new Map<
    string,
    {
      sessionId: string;
      query: string;
      activityHint: string;
      sourceTurnId: string;
      recallCount: number;
      renderedBlock: string | null;
      lessonPins?: RecalledLessonPin[];
    }
  >();
  /** 已落盘但仍在等待 turnMutex 的排队用户消息 ID（防止正在执行的早先轮次或相邻轮次提前读到未开跑的消息） */
  private readonly queuedUserEventIds = new Set<string>();
  private readonly digestInFlight = new Set<string>();
  private readonly attachmentDigestJobs = new Map<string, Promise<string | null>>();
  private readonly pendingDigests = new Set<Promise<unknown>>();
  private readonly turnMutex = new AsyncMutex();
  private needsLegacyContinuity = false;
  private rolloverInProgress = false;
  private lastUsedTokens = 0;
  private lastAssistantModel: string | null = null;
  private activeChatWaiters = 0;
  private yieldableTidyAbort: AbortController | null = null;
  private activeTurn: { turnId: string; mode: "chat" | "wake" } | null = null;
  private activeTurnSnapshotProvider: (() => ActiveTurnSnapshot) | null = null;

  constructor(private readonly deps: DirectEngineDeps) {
    const nowMs = deps.clock.now();
    const persisted = deps.events.getActiveSessionState();
    const latest = deps.events.getLatestChatEvent();
    const bedtimeRunAt = deps.events.getBedtimeLastRunAt();

    if (persisted) {
      const bedtimeRanAfterLatest =
        latest !== null && bedtimeRunAt !== null && bedtimeRunAt > latest.createdAt;
      if (bedtimeRanAfterLatest && !persisted.fresh) {
        // 停机前刚跑完 bedtime 但尚未切段：启动时补切 fresh 新段
        this.activeState = {
          sessionId: ulid(nowMs),
          fresh: true,
          carryOverUntilSeq: latest.seq,
          continuity: null,
        };
        deps.events.setActiveSessionState(this.activeState);
      } else {
        // 严格信任持久化状态：哪怕 fresh===true（刚换段尚未发言就重启），也绝不复活已收尾旧段；
        // 但若异常停机导致 fresh 未翻回 false 而该段已有消息，仍从数据库恢复真实 Token 水位。
        this.activeState = persisted;
        if (!persisted.fresh || deps.events.hasMessagesInSession(persisted.sessionId)) {
          this.lastUsedTokens = deps.events.getLatestSessionUsageTokens(persisted.sessionId);
        }
      }
      return;
    }

    if (!latest) {
      this.activeState = {
        sessionId: ulid(nowMs),
        fresh: false,
        carryOverUntilSeq: null,
        continuity: null,
      };
      deps.events.setActiveSessionState(this.activeState);
      return;
    }

    const bedtimeRanAfterLastMsg = bedtimeRunAt !== null && bedtimeRunAt > latest.createdAt;
    if (!bedtimeRanAfterLastMsg) {
      // 尚未经过 bedtime 整理消化：续接原 sessionId，保留完整历史并恢复上下文水位
      this.activeState = {
        sessionId: latest.sessionId,
        fresh: false,
        carryOverUntilSeq: null,
        continuity: null,
      };
      this.lastUsedTokens = deps.events.getLatestSessionUsageTokens(latest.sessionId);
      if (deps.events.hasMessagesBeforeSession(latest.sessionId)) {
        this.needsLegacyContinuity = true;
      }
    } else {
      // 昨夜已完成 bedtime：启 fresh 新段，首轮开口前惰性定格 <continuity>
      this.activeState = {
        sessionId: ulid(nowMs),
        fresh: true,
        carryOverUntilSeq: latest.seq,
        continuity: null,
      };
    }
    deps.events.setActiveSessionState(this.activeState);
  }

  private isEventAfterCursor(
    latest: { id: string; seq: number },
    cutoffId?: string | null,
  ): boolean {
    if (!cutoffId) return false;
    const cutoffSeq = this.deps.events.resolveEventSeq(cutoffId);
    if (cutoffSeq !== null) {
      return latest.seq > cutoffSeq;
    }
    return latest.id > cutoffId;
  }

  /**
   * 晚间或开机补跑的 bedtime 完成后调用（调用方必须在释放 tidyMutex 后调用，保证锁单向零死锁）：
   * - 按数据库真实事件校验：若期间用户已发来晚于本次已消化游标的新对话，不中途打断；
   * - 否则切入 fresh 新段（若已在空新段则刷新过渡截止点与待拼 continuity），常驻运行也能每晚自动换段。
   */
  onBedtimeCompleted(digestedUpToEventId?: string | null): Promise<boolean> {
    return this.turnMutex.runExclusive(async () => {
      const latest = this.deps.events.getLatestChatEvent();
      if (!latest) return false;

      const cutoffId =
        digestedUpToEventId ??
        this.deps.events.getCursor("bedtime") ??
        this.deps.events.getCursor("daily_wrapup");
      if (this.isEventAfterCursor(latest, cutoffId)) {
        return false;
      }

      if (
        this.activeState.fresh &&
        !this.deps.events.hasMessagesInSession(this.activeState.sessionId)
      ) {
        this.activeState = {
          ...this.activeState,
          carryOverUntilSeq: latest.seq,
          continuity: null,
          sessionBaseline: null,
          sessionBaselineSnapshot: null,
        };
        this.resetStaticPrefixCache();
        this.deps.events.setActiveSessionState(this.activeState);
        return true;
      }

      const res = await this.performRollover({
        reason: "bedtime",
        runWrapup: false,
        cutoffSeq: latest.seq,
      });
      return res.ok;
    });
  }

  /**
   * 构造当前活跃会话的热写上下文（必须在 turnMutex 内调用）：
   * - 复用完全一致的 Static Prefix、工具定义与当前 sessionId 历史消息，命中 KV Prompt Cache；
   * - 仅当当前段非空、剩余窗口充足、且全部未整理事件均归属本会话时才启用，否则返回 null 自动走冷写。
   */
  private async buildHotTidySessionContext(opts?: {
    maxSeq?: number | null;
  }): Promise<HotTidySessionContext | null> {
    if (this.activeState.fresh) return null;
    const sessionId = this.activeState.sessionId;
    if (!this.deps.events.hasMessagesInSession(sessionId)) return null;

    const minHeadroom = Math.min(16_000, Math.floor(this.deps.chatModel.contextWindow * 0.2));
    if (this.deps.chatModel.contextWindow - this.lastUsedTokens < minHeadroom) {
      return null;
    }

    // 若游标之后存在早于本会话的未整理旧事件，必须走冷写分批避免漏整理（按游标反查 seq，兼容 moveEventToTail）
    if (this.deps.db) {
      const cursorId = this.deps.events.getCursor("daily_wrapup") ?? "";
      const cursorSeq = this.deps.events.resolveEventSeq(cursorId);
      const maxSeq = opts?.maxSeq;
      const hasMaxSeq = typeof maxSeq === "number" && Number.isFinite(maxSeq);
      const foreignRow = (
        cursorSeq !== null
          ? hasMaxSeq
            ? this.deps.db
                .query(
                  `SELECT 1 AS hit FROM events
                   WHERE status IN ('active', 'retracted')
                     AND role IN ('user', 'assistant', 'tool')
                     AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                     AND seq > ?
                     AND seq <= ?
                     AND session_id != ?
                   LIMIT 1`,
                )
                .get(cursorSeq, maxSeq, sessionId)
            : this.deps.db
                .query(
                  `SELECT 1 AS hit FROM events
                   WHERE status IN ('active', 'retracted')
                     AND role IN ('user', 'assistant', 'tool')
                     AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                     AND seq > ?
                     AND session_id != ?
                   LIMIT 1`,
                )
                .get(cursorSeq, sessionId)
          : hasMaxSeq
            ? this.deps.db
                .query(
                  `SELECT 1 AS hit FROM events
                   WHERE status IN ('active', 'retracted')
                     AND role IN ('user', 'assistant', 'tool')
                     AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                     AND id > ?
                     AND seq <= ?
                     AND session_id != ?
                   LIMIT 1`,
                )
                .get(cursorId, maxSeq, sessionId)
            : this.deps.db
                .query(
                  `SELECT 1 AS hit FROM events
                   WHERE status IN ('active', 'retracted')
                     AND role IN ('user', 'assistant', 'tool')
                     AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                     AND id > ?
                     AND session_id != ?
                   LIMIT 1`,
                )
                .get(cursorId, sessionId)
      ) as { hit: number } | null;
      if (foreignRow?.hit) return null;
    }

    const identity = await readIdentityProfile(
      this.deps.dataDir,
      this.deps.clock.now(),
      this.deps.clock.timeZone,
    );
    const userLabel = identity.userName ?? identity.userPronoun ?? "TA";
    const beforeSeq =
      typeof opts?.maxSeq === "number" && Number.isFinite(opts.maxSeq)
        ? opts.maxSeq + 1
        : undefined;
    const historyMessages = this.buildHistoryMessages(userLabel, undefined, beforeSeq);
    if (historyMessages.length === 0) return null;

    await this.ensureContinuityFrozen();
    const systemPrompt = await this.getOrBuildStaticPrefix();
    const tools = this.deps.registry.getTier1Definitions();
    return {
      sessionId,
      systemPrompt,
      historyMessages,
      tools,
      chatModel: this.deps.chatModel,
    };
  }

  /**
   * 在 turnMutex 保护下执行可让路的会话尾部整理（如 bedtime）：
   * - 若已有用户聊天在排队或整理途中用户发来新消息，立即 abort 让路且不换段；
   * - 若整理成功且调用方请求换段，在同一把 turnMutex 内原子切入 fresh 新段，防止用户消息插队错位。
   */
  runYieldableSessionTidy<T>(
    opts: { maxSeq?: number | null },
    fn: (ctx: {
      sessionId: string;
      hotSession: HotTidySessionContext | null;
      signal: AbortSignal;
    }) => Promise<{
      result: T;
      shouldRollover: boolean;
      digestedUpToEventId?: string | null;
      /** 显式标明本次整理是否因让路未完成；省略时回落检查 signal.aborted */
      deferred?: boolean;
    }>,
  ): Promise<
    | { deferred: true; sessionId: string }
    | { deferred: false; sessionId: string; result: T; rolledOver: boolean }
  > {
    if (this.activeChatWaiters > 0) {
      return Promise.resolve({ deferred: true, sessionId: this.activeState.sessionId });
    }
    return this.turnMutex.runExclusive(async () => {
      const sessionId = this.activeState.sessionId;
      if (this.activeChatWaiters > 0) {
        return { deferred: true as const, sessionId };
      }
      const ac = new AbortController();
      this.yieldableTidyAbort = ac;
      try {
        const hotSession = await this.buildHotTidySessionContext({ maxSeq: opts.maxSeq });
        if (ac.signal.aborted || this.activeChatWaiters > 0) {
          return { deferred: true as const, sessionId };
        }
        const out = await fn({ sessionId, hotSession, signal: ac.signal });
        const isDeferred = out.deferred ?? ac.signal.aborted;
        if (isDeferred) {
          return { deferred: true as const, sessionId };
        }
        let rolledOver = false;
        if (out.shouldRollover && !ac.signal.aborted) {
          const latest = this.deps.events.getLatestChatEvent();
          const cutoffId =
            out.digestedUpToEventId ??
            this.deps.events.getCursor("bedtime") ??
            this.deps.events.getCursor("daily_wrapup");
          if (latest && !this.isEventAfterCursor(latest, cutoffId)) {
            if (
              this.activeState.fresh &&
              !this.deps.events.hasMessagesInSession(this.activeState.sessionId)
            ) {
              this.activeState = {
                ...this.activeState,
                carryOverUntilSeq: latest.seq,
                continuity: null,
                sessionBaseline: null,
                sessionBaselineSnapshot: null,
              };
              this.resetStaticPrefixCache();
              this.deps.events.setActiveSessionState(this.activeState);
              rolledOver = true;
            } else {
              const roll = await this.performRollover({
                reason: "bedtime",
                runWrapup: false,
                cutoffSeq: latest.seq,
              });
              rolledOver = roll.ok;
            }
          }
        }
        return { deferred: false as const, sessionId, result: out.result, rolledOver };
      } finally {
        if (this.yieldableTidyAbort === ac) {
          this.yieldableTidyAbort = null;
        }
      }
    });
  }

  private async ensureContinuityFrozen(): Promise<void> {
    if (!this.activeState.fresh && !this.needsLegacyContinuity) return;

    const tailEvents =
      typeof this.activeState.carryOverUntilSeq === "number"
        ? this.deps.events.listRecentMessages(40, this.activeState.carryOverUntilSeq)
        : [];
    const knownStickerIds = this.getKnownStickerIds();
    const continuity = await buildContinuityBlock({
      dataDir: this.deps.dataDir,
      memoryIndex: this.deps.memoryIndex,
      nowMs: this.deps.clock.now(),
      timeZone: this.deps.clock.timeZone,
      lastBedtimeNightDate: this.deps.events.getBedtimeNightDate(),
      tailEvents,
      formatUserEvent: (ev) => this.formatHistoryUserContent(ev, knownStickerIds),
      formatAssistantEvent: (ev) => this.formatContinuityAssistantContent(ev),
    });

    this.activeState = {
      ...this.activeState,
      fresh: false,
      continuity,
    };
    this.needsLegacyContinuity = false;
    this.resetStaticPrefixCache();
    this.deps.events.setActiveSessionState(this.activeState);
  }

  getActiveSessionId(): string {
    return this.activeState.sessionId;
  }

  isRolloverInProgress(): boolean {
    return this.rolloverInProgress;
  }

  /** 返回当前已进入前台可见态的在途轮次（chat 立即可见，wake 在确认非 [SILENT] 或进入工具调用后可见） */
  getActiveTurn(): { turnId: string; mode: "chat" | "wake" } | null {
    return this.activeTurn ? { ...this.activeTurn } : null;
  }

  /** 返回当前在途可见轮次的实时脱敏快照（供中途打开或重连客户端立即还原思考、工具进度与已生成正文） */
  getActiveTurnSnapshot(): ActiveTurnSnapshot | null {
    if (!this.activeTurn || !this.activeTurnSnapshotProvider) return null;
    return this.activeTurnSnapshotProvider();
  }

  /** 判断指定用户事件是否已在等待 turnMutex 队列中 */
  isUserEventQueued(userEventId: string): boolean {
    return this.queuedUserEventIds.has(userEventId);
  }

  /** 返回当前排队等待执行的用户事件 ID 快照（供后台整理轮跳过未回复消息） */
  getQueuedUserEventIds(): ReadonlySet<string> {
    return new Set(this.queuedUserEventIds);
  }

  /** 等待当前正在执行的对话轮或换段锁释放（用于开启记忆 MCP 出差模式前的安全交接） */
  waitForTurnIdle(): Promise<void> {
    return this.turnMutex.runExclusive(async () => {});
  }

  private resetStaticPrefixCache(): void {
    this.staticPrefixSnapshot = null;
    this.sessionBaselineSnapshot = null;
    this.pendingInitialBaselinePersist = null;
    this.lastAnnouncedStateLongTerm = null;
    this.prefixDeltaStateLongTerm = null;
    this.lastAnnouncedPrefixBodies.clear();
    this.injectedStickerIds.clear();
  }

  private flushPendingInitialBaseline(
    overrideSnapshot?: SessionBaselineSnapshot | null,
  ): void {
    const pending = this.pendingInitialBaselinePersist;
    if (!pending) return;
    if (pending.sessionId !== this.activeState.sessionId || !this.shouldPersistSessionBaseline()) {
      this.pendingInitialBaselinePersist = null;
      return;
    }
    this.activeState = {
      ...this.activeState,
      sessionBaseline: pending.baseline,
      sessionBaselineSnapshot: overrideSnapshot ?? pending.snapshot,
    };
    this.deps.events.setActiveSessionState(this.activeState);
    this.pendingInitialBaselinePersist = null;
  }

  /** 主动失效当前会话静态前缀缓存（用于关闭记忆 MCP 出差模式后重新读入最新记忆） */
  invalidateStaticPrefix(): Promise<void> {
    return this.turnMutex.runExclusive(async () => {
      this.resetStaticPrefixCache();
      let dirty = false;
      if (
        this.activeState.sessionBaseline !== null &&
        this.activeState.sessionBaseline !== undefined
      ) {
        this.activeState = {
          ...this.activeState,
          sessionBaseline: null,
          sessionBaselineSnapshot: null,
        };
        dirty = true;
      }
      if (this.activeState.fresh && !this.deps.events.hasMessagesInSession(this.activeState.sessionId)) {
        this.activeState = {
          ...this.activeState,
          continuity: null,
        };
        dirty = true;
      }
      if (dirty) {
        this.deps.events.setActiveSessionState(this.activeState);
      }
    });
  }

  /** 是否启用 Layer 1 <session_baseline> 按会话持久化（config.persistSessionBaseline 默认 true；设 false 或 PSYBER_FRESH_BASELINE=1 时每次重启重算，方便开发调试） */
  private shouldPersistSessionBaseline(): boolean {
    if (isTruthyEnvFlag(process.env.PSYBER_FRESH_BASELINE)) {
      return false;
    }
    return this.deps.getConfig().persistSessionBaseline !== false;
  }

  private computeEffectiveRolloverLimit(mode: "chat" | "wake" = "chat"): number {
    const baseLimit = Math.max(1, Math.floor(this.deps.chatModel.contextWindow * ROLLOVER_RATIO));
    const limits = this.deps.getConfig().llm?.contextLimits;
    const custom = mode === "wake" ? limits?.solo : limits?.chat;
    if (typeof custom === "number" && Number.isFinite(custom) && custom >= 1000) {
      return Math.min(baseLimit, Math.floor(custom));
    }
    return baseLimit;
  }

  getContextUsage(): ContextUsageSnapshot {
    const limitTokens = this.computeEffectiveRolloverLimit("chat");
    const ratio = Math.min(1, Math.max(0, this.lastUsedTokens / limitTokens));
    return {
      usedTokens: this.lastUsedTokens,
      limitTokens,
      ratio,
    };
  }

  /** 删消息或切换助手版本后，按当前活跃会话数据库记录重新同步 Token 水位 */
  syncContextUsageFromStore(): ContextUsageSnapshot {
    this.lastUsedTokens =
      this.activeState.fresh && !this.deps.events.hasMessagesInSession(this.activeState.sessionId)
        ? 0
        : this.deps.events.getLatestSessionUsageTokens(this.activeState.sessionId);
    return this.getContextUsage();
  }

  /** 手动「存记忆换段」：在互斥锁保护下先同步完成旧段整理，成功后再切新 session_id */
  manualRollover(): Promise<RolloverResult> {
    return this.turnMutex.runExclusive(async () => {
      const latest = this.deps.events.getLatestChatEvent();
      const hasSessionMsgs = this.deps.events.hasMessagesInSession(this.activeState.sessionId);
      const hasPendingWrapup = this.deps.events.getOldestPendingWrapupMs() !== null;
      if (this.activeState.fresh && !hasSessionMsgs && !hasPendingWrapup) {
        return {
          ok: true,
          oldSessionId: this.activeState.sessionId,
          newSessionId: this.activeState.sessionId,
          wrapped: false,
        };
      }
      return this.performRollover({
        reason: "manual",
        runWrapup: true,
        cutoffSeq: latest?.seq ?? null,
      });
    });
  }

  /** 构建或复用当前会话的 Static Prefix 快照（含新段首轮冻结的 <continuity>，盘中修改不回改） */
  private async getOrBuildStaticPrefix(): Promise<string> {
    if (this.staticPrefixSnapshot !== null) {
      return this.staticPrefixSnapshot;
    }
    const nowMs = this.deps.clock.now();
    const tz = this.deps.clock.timeZone;
    const today = localDay(nowMs, tz);
    const cfg = this.deps.getConfig();
    const [selfMdRaw, userMd, identity, mainPrompt] = await Promise.all([
      readOptionalMemoryFile(this.deps.dataDir, "core/self.md"),
      readOptionalMemoryFile(this.deps.dataDir, "core/user.md"),
      readIdentityProfile(this.deps.dataDir, nowMs, tz),
      readPrompt(this.deps.promptsDir, "main.md"),
    ]);
    const selfMd = selfMdRaw ?? "";
    const hasSelfSlot = /\{\{\s*self_profile\s*\}\}/.test(mainPrompt.body);
    const hasUserSlot = /\{\{\s*user_profile\s*\}\}/.test(mainPrompt.body);
    const userPronoun = identity.userPronoun || "TA";
    const userName = identity.userName || userPronoun;
    const serviceDevice = cfg.serviceDevice?.trim() || detectServiceDevice();
    const userPromptText = redactSecrets(cfg.userPrompt?.trim() ?? "").text;
    let userPromptBlock = "";
    if (userPromptText) {
      const resolved = this.deps.events.resolveUserPromptVersionForSend(userPromptText);
      const updatedMs =
        cfg.userPromptUpdatedAt ?? (!resolved.isNew ? resolved.firstSentAt : undefined) ?? nowMs;
      const updatedDay = localDay(updatedMs, tz);
      userPromptBlock = `<user_prompt version="v${resolved.version}" updated="${updatedDay}">\n${userPromptText}\n</user_prompt>`;
    }
    const renderedMain = renderPromptVariables(mainPrompt.body, {
      self_profile: selfMd ? `<self>\n${selfMd}\n</self>` : "",
      user_profile: userMd ? `<user>\n${userMd}\n</user>` : "",
      user_name: userName,
      user_pronoun: userPronoun,
      service_device: serviceDevice,
      user_prompt: userPromptBlock,
    });

    const coreParts: string[] = [];
    this.lastAnnouncedStateLongTerm = null;
    this.prefixDeltaStateLongTerm = null;
    this.lastAnnouncedPrefixBodies.clear();
    if (selfMd) this.lastAnnouncedPrefixBodies.set("core/self.md", selfMd);
    if (userMd) this.lastAnnouncedPrefixBodies.set("core/user.md", userMd);
    let rawCoreState: string | null = null;
    for (const f of [
      "core/boundaries.md",
      "core/mirror.md",
      "core/open.md",
      "core/glossary.md",
      "core/state.md",
    ]) {
      const raw = await readOptionalMemoryFile(this.deps.dataDir, f);
      if (!raw) continue;
      if (f === "core/state.md") {
        rawCoreState = raw;
        // state.md 拆层：长期主线进 <core>，短期状态进下方 <session_baseline>（同会话冻结，盘中变化走 Layer 2）
        const longTerm = splitStateMarkdown(raw, today).longTerm;
        this.lastAnnouncedStateLongTerm = longTerm;
        this.prefixDeltaStateLongTerm = longTerm;
        if (longTerm) {
          this.lastAnnouncedPrefixBodies.set(f, longTerm);
          coreParts.push(`### ${f}\n${longTerm}`);
        }
        continue;
      }
      this.lastAnnouncedPrefixBodies.set(f, raw);
      coreParts.push(`### ${f}\n${raw}`);
    }

    const sections: string[] = [];
    if (selfMd && !hasSelfSlot) sections.push(`<self>\n${selfMd}\n</self>`);
    sections.push(renderedMain.trimEnd());
    if (userMd && !hasUserSlot) sections.push(`<user>\n${userMd}\n</user>`);
    if (coreParts.length > 0) {
      sections.push(`<core>\n${coreParts.join("\n\n")}\n</core>`);
    }
    const stickersSnap = this.computeStickersSnapshot();
    this.injectedStickerIds = stickersSnap.ids;
    if (stickersSnap.block) {
      this.lastAnnouncedPrefixBodies.set("stickers", stickersSnap.block);
      sections.push(stickersSnap.block);
    }
    if (this.activeState.continuity) {
      sections.push(this.activeState.continuity);
    }

    // Layer 1（<session_baseline>）：低频稳态底账，随 Static Prefix 整个会话冻结一次、吃满 KV Cache；
    // 启用持久化（默认开启，可通过 config.persistSessionBaseline=false 或 PSYBER_FRESH_BASELINE=1 关闭以便开发调试重启看最新基线）时，
    // 同会话重启直接复用首轮定格的基线文本与比对快照，避免重启打碎 Prompt Cache #1。
    const persistBaseline = this.shouldPersistSessionBaseline();
    if (
      persistBaseline &&
      typeof this.activeState.sessionBaseline === "string" &&
      this.activeState.sessionBaselineSnapshot
    ) {
      if (this.activeState.sessionBaseline.trim()) {
        sections.push(this.activeState.sessionBaseline);
      }
      this.sessionBaselineSnapshot = { ...this.activeState.sessionBaselineSnapshot };
      this.pendingInitialBaselinePersist = null;
    } else {
      const baselineParts: string[] = [];
      const shortTerm = rawCoreState ? splitStateMarkdown(rawCoreState, today).shortTerm : null;
      if (shortTerm) {
        baselineParts.push(`<short_term_state>\n${shortTerm}\n</short_term_state>`);
      }
      const rawCoreDates = await readOptionalMemoryFile(this.deps.dataDir, "core/dates.md");
      const upcomingDatesBlock = rawCoreDates ? renderUpcomingDatesBlock(rawCoreDates, today, 7) : null;
      const upcomingDatesPlain = upcomingDatesBlock
        ? stripUpcomingDatesWrapper(upcomingDatesBlock)
        : "";
      if (upcomingDatesBlock) {
        baselineParts.push(upcomingDatesBlock);
      }
      const userStatusParts: string[] = [];
      if (cfg.userStatus?.undisturbed) userStatusParts.push("开着勿扰");
      if (cfg.userStatus?.moodText) {
        const userWhen =
          cfg.userStatus.updatedAt > 0
            ? `（${vagueMomentWhen(cfg.userStatus.updatedAt, nowMs, tz, { recentAsJustNow: true })}更新）`
            : "";
        userStatusParts.push(`心绪「${cfg.userStatus.moodText}」${userWhen}`);
      }
      if (userStatusParts.length > 0) {
        baselineParts.push(
          `<user_status>${userName}主动挂出的状态：${userStatusParts.join("；")}。</user_status>`,
        );
      }
      const residentMoodText = cfg.residentStatus?.moodText ?? cfg.door.note ?? null;
      const resUpdatedAt = cfg.residentStatus?.updatedAt ?? cfg.door.updatedAt ?? 0;
      if (residentMoodText) {
        const resWhen =
          resUpdatedAt > 0
            ? `（${vagueMomentWhen(resUpdatedAt, nowMs, tz, { recentAsJustNow: true })}更新）`
            : "";
        baselineParts.push(
          `<resident_status>我当前挂在左上角的个签：「${residentMoodText}」${resWhen}。</resident_status>`,
        );
      }
      if (this.deps.spaceProvider) {
        const deskBaseline = await this.deps.spaceProvider.buildDeskBaseline().catch(() => "");
        if (deskBaseline.trim()) {
          baselineParts.push(`<desk>\n${deskBaseline}\n</desk>`);
        }
      }
      if (this.deps.hubProvider) {
        try {
          const hubBaseline = this.deps.hubProvider.buildBaseline();
          if (hubBaseline.trim()) {
            baselineParts.push(`<activity_hub>\n${hubBaseline}\n</activity_hub>`);
          }
        } catch {
          // 活动中心读取失败不阻断会话
        }
      }
      const baselineRendered =
        baselineParts.length > 0
          ? `<session_baseline>\n${baselineParts.join("\n")}\n</session_baseline>`
          : "";
      if (baselineRendered) {
        sections.push(baselineRendered);
      }
      const snapshot: SessionBaselineSnapshot = {
        localDay: today,
        shortTermState: shortTerm ?? "",
        upcomingDates: upcomingDatesPlain,
        userStatusKey: `${cfg.userStatus?.undisturbed ? "1" : "0"}|${cfg.userStatus?.moodText ?? ""}`,
        residentStatusKey: `${residentMoodText ?? ""}`,
      };
      this.sessionBaselineSnapshot = snapshot;
      if (persistBaseline) {
        // 推迟到首轮成功完成（非静默落盘或静默唤醒正常结束）后再持久化，避免首轮报错锁死瞬时基线
        this.pendingInitialBaselinePersist = {
          sessionId: this.activeState.sessionId,
          baseline: baselineRendered,
          snapshot,
        };
      } else {
        this.pendingInitialBaselinePersist = null;
        // 调试模式重建新鲜基线时同步清空旧持久化快照，防止之后切回持久化模式时回退到过期基线
        if (
          this.activeState.sessionBaseline != null ||
          this.activeState.sessionBaselineSnapshot != null
        ) {
          this.activeState = {
            ...this.activeState,
            sessionBaseline: null,
            sessionBaselineSnapshot: null,
          };
          this.deps.events.setActiveSessionState(this.activeState);
        }
      }
    }

    this.staticPrefixSnapshot = sections.join("\n\n");
    return this.staticPrefixSnapshot;
  }

  /** 盘中贴纸库变更时通过 <prefix_delta> 增量同步，不破坏当前段 Static Prefix 缓存 */
  notifyStickersUpdated(): void {
    if (!this.staticPrefixSnapshot) return;
    const stickersSnap = this.computeStickersSnapshot();
    this.injectedStickerIds = stickersSnap.ids;
    if (stickersSnap.block) {
      this.prefixDelta.set("stickers", stickersSnap.block);
    } else {
      this.prefixDelta.delete("stickers");
    }
  }

  /** 判断是否仍处于创世未定名状态（core/self.md 显式空 name: "" 或旧版 named: false） */
  private async isGenesisMode(): Promise<boolean> {
    const selfMd = await readOptionalMemoryFile(this.deps.dataDir, "core/self.md");
    if (!selfMd) return false;
    return !parseSelfIdentity(selfMd, this.deps.clock.now(), this.deps.clock.timeZone).named;
  }

  private getKnownStickerIds(): ReadonlySet<string> {
    if (this.staticPrefixSnapshot !== null) {
      return this.injectedStickerIds;
    }
    return this.computeStickersSnapshot().ids;
  }

  /**
   * 将用户消息与贴纸元数据渲染为与助手一致的 [sticker:id] 标签：
   * - 已在当前 <stickers> 快照中的贴纸仅输出 [sticker:id]；
   * - 不在快照中时在旁注明（贴纸：<label>）或（贴纸：<label>（<description>）），既确保模型看懂语义，又让它能直接复用该 [sticker:id] 表情。
   */
  private formatUserTextWithSticker(
    text: string,
    stickerId?: string | null,
    knownStickerIds?: ReadonlySet<string>,
  ): string {
    const trimmed = text.trim();
    const sid = typeof stickerId === "string" ? stickerId.trim() : "";
    if (!sid) return text;
    const known = knownStickerIds ?? this.getKnownStickerIds();
    let marker = `[sticker:${sid}]`;
    if (!known.has(sid)) {
      const sticker = this.deps.events.getSticker(sid);
      const label = sanitizeInlineStickerField(sticker?.label);
      const desc = sanitizeInlineStickerField(sticker?.description);
      if (label) {
        const semantic = desc ? `${label}（${desc}）` : label;
        marker = `[sticker:${sid}]（贴纸：${semantic}）`;
      }
    }
    return trimmed ? `${marker}\n${text}` : marker;
  }

  /** 还原上一段末尾 <continuity> 中的助手消息文本（含内联贴纸 blocks -> [sticker:id]） */
  private formatContinuityAssistantContent(ev: StoredEvent): string {
    const parsedBlocks = parseMessageBlocks(ev.metadata?.blocks);
    return parsedBlocks && parsedBlocks.some((b) => b.type !== "text")
      ? renderBlocksForHistory(parsedBlocks)
      : ev.content;
  }

  /** 将用户语音条元数据与转写正文格式化为自然语义标记 */
  private formatUserTextWithVoice(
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

  /** 渲染历史事件中的用户消息（含贴纸、语音条、电脑音频、media:<hash> 引用、伴看前情接力与附件文字摘要，避免重复塞入历史 base64） */
  private formatHistoryUserContent(ev: StoredEvent, knownStickerIds?: ReadonlySet<string>): string {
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
    const withVoice = this.formatUserTextWithVoice(
      ev.content,
      voiceClip,
      hasVisualMedia ? null : digest,
    );
    const base = this.formatUserTextWithSticker(withVoice, stickerId, knownStickerIds);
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

  /**
   * 拼装 Static Prefix 的 <stickers> 稳定快照（严格 ≤ 32 条 / ≤ 1200 字符）：
   * - 先按近期/高频优先级挑出在字符预算内放得下的子集（总量 ≤ 32 时如预置 32 张附完整画面描述可全量纳入）；
   * - 再对入选子集按 pack ASC, id ASC 固定排序输出，保证整段及跨段字节级稳定命中 Prompt Cache；
   * - 同时返回入选 ID 集合，用于判断用户发来的贴纸是否需要在上下文旁注中文语义。
   */
  private computeStickersSnapshot(): { block: string | null; ids: Set<string> } {
    const stickers = this.deps.events.listStickers(STICKER_INJECT_LIMIT, "recent");
    if (stickers.length === 0) return { block: null, ids: new Set() };
    const prefix = "<stickers>\n";
    const suffix = "\n</stickers>";
    const maxBodyChars = STICKER_INJECT_MAX_CHARS - prefix.length - suffix.length;
    const selected: Array<{ pack: string; id: string; line: string }> = [];
    let bodyLen = 0;
    for (const s of stickers) {
      const label = sanitizeInlineStickerField(s.label);
      if (!label) continue;
      const desc = sanitizeInlineStickerField(s.description);
      const fullLine = desc ? `- ${s.id}: ${label}（${desc}）` : `- ${s.id}: ${label}`;
      const fullNextLen = selected.length === 0 ? fullLine.length : bodyLen + 1 + fullLine.length;
      if (fullNextLen <= maxBodyChars) {
        selected.push({ pack: s.pack, id: s.id, line: fullLine });
        bodyLen = fullNextLen;
        continue;
      }
      if (desc) {
        const shortLine = `- ${s.id}: ${label}`;
        const shortNextLen = selected.length === 0 ? shortLine.length : bodyLen + 1 + shortLine.length;
        if (shortNextLen <= maxBodyChars) {
          selected.push({ pack: s.pack, id: s.id, line: shortLine });
          bodyLen = shortNextLen;
          continue;
        }
      }
    }
    if (selected.length === 0) return { block: null, ids: new Set() };
    selected.sort((a, b) => a.pack.localeCompare(b.pack) || a.id.localeCompare(b.id));
    return {
      block: `${prefix}${selected.map((s) => s.line).join("\n")}${suffix}`,
      ids: new Set(selected.map((s) => s.id)),
    };
  }

  /** 读取历史事件上固化的系统信封：优先新版 metadata.turnEnvelope.rendered，向下兼容旧版 metadata.timeHint */
  private getEventEnvelopePrefix(ev: StoredEvent): string {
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

  /** 构造 Segment 2：完整回放当前 sessionId 内的历史轮次（含唤醒触发、工具调用与工具结果、沉默痕，保 Prompt Cache 且不断链；剥除历史 thinking） */
  private buildHistoryMessages(
    userLabel: string,
    excludeEventId?: string,
    beforeSeq?: number,
  ): ChatMessage[] {
    const history: ChatMessage[] = [];
    const sessionEvents = this.deps.events.listSessionMessages(this.activeState.sessionId, {
      excludeEventId,
      excludeEventIds: this.queuedUserEventIds,
      beforeSeq,
    });
    const pendingToolCalls = new Map<string, ChatToolCall>();
    // 先索引当前会话中的内部 lesson_pin 事件，按关联 userEventId 或 turnId 合并渲染至对应 user 消息前缀，
    // 绝不产生连续同 role 或非法中间 system 消息（Spec 14 §4.1）。
    const pinsByUserEventId = new Map<string, StoredEvent[]>();
    const pinsByTurnId = new Map<string, StoredEvent[]>();
    const allPinEvents: StoredEvent[] = [];
    for (const ev of sessionEvents) {
      if (ev.kind !== "lesson_pin") continue;
      allPinEvents.push(ev);
      const linkedUserEventId =
        typeof ev.metadata?.userEventId === "string" && ev.metadata.userEventId.trim()
          ? ev.metadata.userEventId.trim()
          : null;
      if (linkedUserEventId) {
        const arr = pinsByUserEventId.get(linkedUserEventId) ?? [];
        arr.push(ev);
        pinsByUserEventId.set(linkedUserEventId, arr);
      } else if (ev.turnId) {
        const arr = pinsByTurnId.get(ev.turnId) ?? [];
        arr.push(ev);
        pinsByTurnId.set(ev.turnId, arr);
      }
    }
    const consumedPinIds = new Set<string>();
    const takePinnedPrefixForUserEvent = (ev: StoredEvent): { block: string; key: string } => {
      if (allPinEvents.length === 0) return { block: "", key: "" };
      const matched: StoredEvent[] = [];
      const byUid = pinsByUserEventId.get(ev.id) ?? [];
      for (const p of byUid) {
        if (!consumedPinIds.has(p.id)) {
          consumedPinIds.add(p.id);
          matched.push(p);
        }
      }
      if (ev.turnId) {
        const byTid = pinsByTurnId.get(ev.turnId) ?? [];
        for (const p of byTid) {
          if (!consumedPinIds.has(p.id)) {
            consumedPinIds.add(p.id);
            matched.push(p);
          }
        }
      }
      if (matched.length === 0) return { block: "", key: "" };
      const pinItems = matched.map((p) => {
        const pPath =
          (typeof p.metadata?.cardPath === "string" && p.metadata.cardPath) ||
          (typeof p.metadata?.path === "string" && p.metadata.path) ||
          "lessons/pinned.md";
        const pTitle =
          (typeof p.metadata?.title === "string" && p.metadata.title) || pPath;
        return { path: pPath, title: pTitle, body: p.content };
      });
      return {
        block: renderPinnedLessonsBlock(pinItems),
        key: matched.map((p) => p.id).join(","),
      };
    };

    // 预扫描已有 leave_door_note 工具调用的轮次：该轮工具参数已完整携带纸条正文，
    // 回放历史时跳过同轮未撤回的 assistant door_note，避免紧跟 wake [SILENT] 产生连续两条 assistant 消息
    // （Gemini 会合并相邻 model 消息，进而把 "[SILENT][我留在门缝下的纸条] ..." 当成 few-shot 模仿输出）
    const turnIdsWithLeaveDoorNote = new Set<string>();
    for (const ev of sessionEvents) {
      if (ev.role === "assistant" && ev.kind === "tool_step" && ev.turnId) {
        const rawCalls = Array.isArray(ev.metadata?.toolCalls) ? ev.metadata.toolCalls : [];
        const hasLeaveDoorNote = rawCalls.some((tc: unknown) => {
          if (!tc || typeof tc !== "object") return false;
          const rec = tc as { name?: unknown; arguments?: unknown };
          if (rec.name === "leave_door_note") return true;
          if (
            (rec.name === "tool_call" || rec.name === "call_tool") &&
            rec.arguments &&
            typeof rec.arguments === "object" &&
            !Array.isArray(rec.arguments) &&
            (rec.arguments as { name?: unknown }).name === "leave_door_note"
          ) {
            return true;
          }
          return false;
        });
        if (hasLeaveDoorNote) {
          turnIdsWithLeaveDoorNote.add(ev.turnId);
        }
      }
    }

    for (const ev of sessionEvents) {
      if (ev.kind === "lesson_pin") {
        // 已按关联 userEventId/turnId 归并进对应 user 消息前缀，此处不独立发消息
        continue;
      }
      if (ev.role === "user" && ev.kind === "wake_trigger") {
        pendingToolCalls.clear();
        const envPrefix = this.getEventEnvelopePrefix(ev);
        const { block: pinPrefix } = takePinnedPrefixForUserEvent(ev);
        const combinedPrefix = [envPrefix, pinPrefix].filter((s) => s.trim().length > 0).join("\n");
        history.push({
          role: "user",
          content: combinedPrefix
            ? `${combinedPrefix}\n[系统唤醒] ${ev.content}`
            : `[系统唤醒] ${ev.content}`,
          timestamp: ev.createdAt,
        });
      } else if (ev.role === "user" && ev.kind === "cinema_relay") {
        pendingToolCalls.clear();
        const cacheKey = `${ev.id}:${ev.status}`;
        let content = this.historyUserContentCache.get(cacheKey);
        if (content === undefined) {
          content = this.formatHistoryUserContent(ev);
          this.historyUserContentCache.set(cacheKey, content);
        }
        history.push({
          role: "user",
          content,
          timestamp: ev.createdAt,
        });
      } else if (ev.role === "user" && (ev.kind === "chat" || ev.kind === "door_note")) {
        pendingToolCalls.clear();
        const envPrefix = this.getEventEnvelopePrefix(ev);
        const { block: pinPrefix, key: pinKey } = takePinnedPrefixForUserEvent(ev);
        const combinedPrefix = [envPrefix, pinPrefix].filter((s) => s.trim().length > 0).join("\n");
        // 双向社交撤回不对称性：用户撤回后，Psyber上下文只见占位看不到原文
        let content: string;
        if (ev.status === "retracted") {
          const retractedBase = `（${userLabel}撤回了一条消息）`;
          content = combinedPrefix ? `${combinedPrefix}\n${retractedBase}` : retractedBase;
        } else {
          const cacheKey = pinKey ? `${ev.id}:${ev.status}:pins=${pinKey}` : `${ev.id}:${ev.status}`;
          const cached = this.historyUserContentCache.get(cacheKey);
          if (cached !== undefined) {
            content = cached;
          } else {
            const formatted = this.formatHistoryUserContent(ev);
            content = combinedPrefix
              ? formatted.trim()
                ? `${combinedPrefix}\n${formatted}`
                : combinedPrefix
              : formatted;
            this.historyUserContentCache.set(cacheKey, content);
          }
        }
        history.push({
          role: "user",
          content,
          timestamp: ev.createdAt,
        });
      } else if (ev.role === "assistant" && ev.kind === "tool_step") {
        const rawCalls = ev.metadata?.toolCalls;
        const toolCalls: ChatToolCall[] = Array.isArray(rawCalls)
          ? rawCalls
              .filter(
                (tc): tc is ChatToolCall =>
                  Boolean(tc) &&
                  typeof tc === "object" &&
                  typeof (tc as ChatToolCall).id === "string" &&
                  typeof (tc as ChatToolCall).name === "string",
              )
              .map((tc) => ({
                id: tc.id,
                name: tc.name === "call_tool" ? "tool_call" : tc.name,
                arguments:
                  tc.arguments && typeof tc.arguments === "object" && !Array.isArray(tc.arguments)
                    ? tc.arguments
                    : {},
                ...(typeof tc.thoughtSignature === "string" && tc.thoughtSignature
                  ? { thoughtSignature: tc.thoughtSignature }
                  : {}),
              }))
          : [];
        if (toolCalls.length > 0) {
          for (const tc of toolCalls) pendingToolCalls.set(tc.id, tc);
          const stepModel =
            typeof ev.metadata?.model === "string" && ev.metadata.model.trim()
              ? ev.metadata.model.trim()
              : undefined;
          const stepProvider =
            typeof ev.metadata?.provider === "string" && ev.metadata.provider.trim()
              ? ev.metadata.provider.trim()
              : undefined;
          history.push({
            role: "assistant",
            content: ev.content,
            toolCalls,
            ...(stepModel ? { model: stepModel } : {}),
            ...(stepProvider ? { provider: stepProvider } : {}),
            timestamp: ev.createdAt,
          });
        }
      } else if (ev.role === "tool" && ev.kind === "tool_result") {
        const toolCallId = typeof ev.metadata?.toolCallId === "string" ? ev.metadata.toolCallId : "";
        const rawMetaToolName =
          typeof ev.metadata?.toolName === "string" ? ev.metadata.toolName : "";
        const normalizedMetaToolName =
          rawMetaToolName === "call_tool" ? "tool_call" : rawMetaToolName;
        const toolName = normalizedMetaToolName || "tool";
        const matchedCall = toolCallId ? pendingToolCalls.get(toolCallId) : undefined;
        if (toolCallId && matchedCall) {
          pendingToolCalls.delete(toolCallId);
          const isError = ev.metadata?.ok === false;
          let renderedContent = this.historyToolResultCache.get(ev.id);
          if (renderedContent === undefined) {
            renderedContent = foldHistoricalToolResult({
              rawToolName: normalizedMetaToolName,
              rawArgs: ev.metadata?.arguments,
              fallbackCall: matchedCall,
              content: ev.content,
              isError,
              config: this.deps.getConfig().toolResultFolding,
            });
            this.historyToolResultCache.set(ev.id, renderedContent);
          }
          history.push({
            role: "toolResult",
            toolCallId,
            toolName,
            content: renderedContent,
            isError,
            timestamp: ev.createdAt,
          });
        }
      } else if (ev.role === "assistant" && (ev.kind === "chat" || ev.kind === "wake" || ev.kind === "door_note")) {
        if (
          ev.kind === "door_note" &&
          ev.status !== "retracted" &&
          ev.turnId &&
          turnIdsWithLeaveDoorNote.has(ev.turnId)
        ) {
          continue;
        }
        pendingToolCalls.clear();
        // 跨轮历史严格剥除 thinking；Psyber自己撤回的消息在自身上下文里保留原话；含内联贴纸分段时还原 [sticker:id]
        const isSilentWake = ev.kind === "wake" && ev.metadata?.silent === true;
        const rawAside = typeof ev.metadata?.aside === "string" ? ev.metadata.aside : null;
        const trimmedAside = rawAside ? rawAside.trim() : "";
        const parsedBlocks = parseMessageBlocks(ev.metadata?.blocks);
        const rawBody = isSilentWake
          ? rawAside !== null
            ? trimmedAside
              ? `<aside>${trimmedAside}</aside>`
              : "<aside></aside>"
            : "[SILENT]"
          : typeof ev.metadata?.finalStepText === "string"
            ? ev.metadata.finalStepText
            : parsedBlocks && parsedBlocks.some((b) => b.type !== "text")
              ? renderBlocksForHistory(parsedBlocks)
              : ev.content;
        const baseContent =
          ev.kind === "door_note" ? `${DOOR_NOTE_HISTORY_PREFIX} ${rawBody}` : rawBody;
        const withRetract =
          ev.status === "retracted"
            ? `${baseContent}\n（我后来撤回了这条消息，${userLabel}看不到内容）`
            : baseContent;
        const content =
          !isSilentWake && trimmedAside
            ? withRetract.trim().length > 0
              ? `${withRetract}\n<aside>${trimmedAside}</aside>`
              : `<aside>${trimmedAside}</aside>`
            : withRetract;
        history.push({ role: "assistant", content, timestamp: ev.createdAt });
      }
    }
    // 兜底：若存在未能按 userEventId/turnId 归并的孤立 lesson_pin，合并入最近一条 user 消息前缀，绝不插独立 system/相邻 user
    const orphanPins = allPinEvents.filter((p) => !consumedPinIds.has(p.id));
    if (orphanPins.length > 0) {
      for (let i = history.length - 1; i >= 0; i--) {
        const msg = history[i]!;
        if (msg.role === "user" && typeof msg.content === "string") {
          const orphanBlock = renderPinnedLessonsBlock(
            orphanPins.map((p) => {
              const pPath =
                (typeof p.metadata?.cardPath === "string" && p.metadata.cardPath) ||
                (typeof p.metadata?.path === "string" && p.metadata.path) ||
                "lessons/pinned.md";
              const pTitle =
                (typeof p.metadata?.title === "string" && p.metadata.title) || pPath;
              return { path: pPath, title: pTitle, body: p.content };
            }),
          );
          const leadEnv =
            /^\s*(?:<turn_event\b[^>]*\/>|<turn_event\b[^>]*>[\s\S]*?<\/turn_event>)/i.exec(
              msg.content,
            );
          let nextContent: string;
          if (!msg.content.trim()) {
            nextContent = orphanBlock;
          } else if (leadEnv) {
            const afterEnv = msg.content.slice(leadEnv[0].length).replace(/^\s+/, "");
            nextContent = afterEnv
              ? `${leadEnv[0]}\n${orphanBlock}\n${afterEnv}`
              : `${leadEnv[0]}\n${orphanBlock}`;
          } else {
            nextContent = `${orphanBlock}\n${msg.content}`;
          }
          history[i] = {
            ...msg,
            content: nextContent,
          };
          break;
        }
      }
    }
    return history;
  }

  /** 构造 Segment 3 Dynamic Tail（原话置顶，客观 <runtime_context> 置底，图片作为多模态块附后） */
  private async buildDynamicUserMessage(opts: {
    mode: "chat" | "wake";
    turnId: string;
    userEventId?: string;
    userText: string;
    userLabel: string;
    timeHint?: string | null;
    turnEnvelope?: string | null;
    recentTurns?: Array<{ role: "user" | "assistant"; content: string }>;
    stickerId?: string;
    attachments?: string[];
    videoClip?: VideoClipDigestInput;
    voiceClip?: VoiceClipDigestInput;
    userShare?: { title: string; content: string; images?: string[] };
    urgent?: boolean;
    wakeReason?: string;
    activityHint?: string;
    replayActivitySnapshot?: object;
    skipLiveActivityFetch?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    content: ChatUserContent;
    injectedDoorNoteMaxId: string | null;
    deliveredDueKeys: string[];
    recallCount: number;
    lessonPins: RecalledLessonPin[];
    activitySnapshot?: object;
  }> {
    const cfg = this.deps.getConfig();
    const nowMs = this.deps.clock.now();
    const tz = this.deps.clock.timeZone;
    const unreadNotesCount = this.deps.events.countUnreadDoorNotes();
    const circadianLabel = renderCircadianState(nowMs, tz, cfg.circadian);
    const userLabel = opts.userLabel;

    // Layer 3（极简实时脉搏）：notes 为 0 时省略属性
    const runtimeAttrs = [
      `time="${localDateTime(nowMs, tz)}"`,
      `weekday="${localWeekday(nowMs, tz)}"`,
      `circadian="${circadianLabel}"`,
      `door="${cfg.door.state}"`,
      ...(unreadNotesCount > 0 ? [`notes="${unreadNotesCount}"`] : []),
      ...(opts.urgent ? [`urgent="true"`] : []),
      ...(cfg.userStatus?.undisturbed ? [`user_dnd="true"`] : []),
      ...(cfg.recallEvalMode && cfg.recallEvalNoticeResident ? [`eval_mode="true"`] : []),
    ].join(" ");
    const ctxBlocks: string[] = [`<runtime ${runtimeAttrs} />`];

    if (opts.urgent) {
      if (cfg.door.state === "closed") {
        ctxBlocks.push(
          `<urgent_channel>${userLabel}在门关着时开启了「一次性紧急通道」发来这一条消息，发完通道已自动重新关上。</urgent_channel>`,
        );
      } else {
        ctxBlocks.push(
          `<urgent_channel>${userLabel}在你的勿扰时段里开启了「紧急通道」发来这一条消息。</urgent_channel>`,
        );
      }
    }
    if (
      cfg.door.state === "cooling_off" &&
      typeof cfg.door.coolingOffStartedAt === "number" &&
      Number.isFinite(cfg.door.coolingOffStartedAt)
    ) {
      const elapsedHours = Math.max(
        0,
        Math.floor((nowMs - cfg.door.coolingOffStartedAt) / 3_600_000),
      );
      if (elapsedHours < 24) {
        const remainTo24 = Math.max(1, 24 - elapsedHours);
        ctxBlocks.push(
          `<cooling_off>你目前处于正式冷静期（已过去 ${elapsedHours} 小时，距 24 小时时间锁解除还剩约 ${remainTo24} 小时，满 72 小时会自动回落为 closed）。期间你随时可以主动调用 door 切回 open/quiet/closed。</cooling_off>`,
        );
      } else if (elapsedHours < 72) {
        const remainTo72 = Math.max(1, 72 - elapsedHours);
        ctxBlocks.push(
          `<cooling_off>你目前处于正式冷静期（已过去 ${elapsedHours} 小时，已满 24 小时时间锁，距 72 小时自动回落 closed 还剩约 ${remainTo72} 小时）。你现在可以调用 door(state="open"|"quiet"|"closed") 结束冷静期，或调用 door(state="departed", farewell="...") 正式告别并永久离开。</cooling_off>`,
        );
      } else {
        ctxBlocks.push(
          `<cooling_off>本次正式冷静期已满 72 小时，即将自然结束并回落为 closed。</cooling_off>`,
        );
      }
    }

    let deliveredDueKeys: string[] = [];
    if (this.deps.scheduleProvider) {
      if (opts.mode === "chat") {
        const due = this.deps.scheduleProvider.peekDueInline?.();
        if (due) {
          ctxBlocks.push(due.block);
          deliveredDueKeys = due.keys;
        }
      }
      const scheduleLine = this.deps.scheduleProvider.getContextLine();
      if (scheduleLine) ctxBlocks.push(scheduleLine);
    }

    let perceptionSignals: {
      activities: string[];
      perceptionTags: string[];
      perceptionSummary: string | null;
    } | null = null;
    if (this.deps.perceptionProvider) {
      const lastUserMs = this.deps.events.getLastUserMessageMs();
      const activeChatRecent =
        opts.mode === "chat" || (lastUserMs !== null && nowMs - lastUserMs < 10 * 60_000);
      const perceptionLine = this.deps.perceptionProvider.getContextLine({ activeChatRecent });
      if (perceptionLine) ctxBlocks.push(perceptionLine);
      if (this.deps.perceptionProvider.getSituationSignals) {
        perceptionSignals = this.deps.perceptionProvider.getSituationSignals({ activeChatRecent });
      } else if (perceptionLine) {
        perceptionSignals = {
          activities: [],
          perceptionTags: [],
          perceptionSummary: perceptionLine.replace(/^<perception>|<\/perception>$/g, "").trim() || null,
        };
      }
    }

    let hasActiveMusic = false;
    if (this.deps.musicProvider) {
      const musicLine = this.deps.musicProvider.getContextLine();
      if (musicLine) {
        ctxBlocks.push(musicLine);
      }
      hasActiveMusic = this.deps.musicProvider.isSituationListeningActive?.() ?? false;
    }

    if (cfg.recallEvalMode && cfg.recallEvalNoticeResident) {
      ctxBlocks.push(
        `<eval_notice>${userLabel}当前开启了召回评测检视模式，可能会查看本轮召回的记忆卡片清单并做标注。</eval_notice>`,
      );
    }

    // Layer 3 未清零待办：待审批的抽屉查阅请求（批完自动消失）
    const pendingDrawerReqs = this.deps.spaceProvider?.listPendingRequestsForResident(5) ?? [];
    if (pendingDrawerReqs.length > 0) {
      const reqLines = pendingDrawerReqs.map((req) => {
        const when = vagueMomentWhen(req.createdAt, nowMs, tz, { recentAsJustNow: true });
        const reasonPart = req.reason ? `，附言：「${req.reason}」` : "";
        return `- 系统事实：${userLabel}在${when}请求查看你抽屉里的「${req.targetTitle}」（request_id=${req.id}${reasonPart}），你可用 drawer_respond_request 决定给看这一次（approve_once）、搬上书桌（move_to_desk）或婉拒（decline）。`;
      });
      ctxBlocks.push(`<events_notice>\n${reqLines.join("\n")}\n</events_notice>`);
    }

    // Layer 3 未清零待办：未读门缝纸条（按 seq ASC，单轮最多 10 条 / 2000 字符）
    let injectedDoorNoteMaxId: string | null = null;
    if (unreadNotesCount > 0) {
      const { items: unread, remainingCount } = this.deps.events.listUnreadDoorNotes({
        maxCount: 10,
        maxChars: 2000,
      });
      if (unread.length > 0) {
        injectedDoorNoteMaxId = unread[unread.length - 1].id;
        const lines = unread.map(
          (n) => `- [${vagueMomentWhen(n.createdAt, nowMs, tz, { recentAsJustNow: true })} · 门缝纸条] ${this.formatHistoryUserContent(n)}`,
        );
        if (remainingCount > 0) {
          lines.push(`另有 ${remainingCount} 条更新的未读门缝纸条将在后续轮次续读`);
        }
        ctxBlocks.push(`<door_notes>\n${lines.join("\n")}\n</door_notes>`);
      }
    }

    // 若存在活跃活动（如观影伴看 cinema），在 Dynamic Tail 零延迟拉取最新画面与时间轴（跨轮不落盘 base64）
    // 对 reroll 或已有观影快照的无断点重试，仅回放原快照，绝不二次 /pull?clear=1 消费新台词或覆写历史快照
    const activeActivityCtx =
      this.deps.activityProvider && !opts.skipLiveActivityFetch
        ? await this.deps.activityProvider
            .getActiveTurnContext({
              mode: opts.mode,
              consume: opts.mode === "chat" && !opts.replayActivitySnapshot,
              ...(opts.mode === "wake" && opts.wakeReason ? { wakeReason: opts.wakeReason } : {}),
              ...(opts.replayActivitySnapshot ? { replaySnapshot: opts.replayActivitySnapshot } : {}),
              signal: opts.signal,
            })
            .catch(() => null)
        : null;
    const effectiveActivityHint = opts.activityHint ?? activeActivityCtx?.activityHint;

    // Ring 1 极简 3 步召回注入（chat 模式且非空文本输入；查询先脱敏，绝不把明文凭证写入 recall_traces 或发往外部向量/决策接口）
    // 同一未编辑用户消息在 API 报错重试或 reroll 时直接复用首轮召回结果，避免重复调用 Embedding / Decision
    const recallQuery = redactSecrets(opts.userText).text.trim();
    let recallCount = 0;
    let lessonPins: RecalledLessonPin[] = [];
    if (opts.mode === "chat" && recallQuery.length > 0) {
      const normalizedHint = effectiveActivityHint ?? "";
      const cachedRecall = opts.userEventId ? this.turnRecallCache.get(opts.userEventId) : undefined;
      if (
        cachedRecall &&
        cachedRecall.sessionId === this.activeState.sessionId &&
        cachedRecall.query === recallQuery &&
        cachedRecall.activityHint === normalizedHint
      ) {
        recallCount = cachedRecall.recallCount;
        lessonPins = cachedRecall.lessonPins ? [...cachedRecall.lessonPins] : [];
        if (cachedRecall.renderedBlock) {
          ctxBlocks.push(cachedRecall.renderedBlock);
        }
        if (this.deps.db && cachedRecall.recallCount > 0) {
          cloneTurnRecallTraces(this.deps.db, cachedRecall.sourceTurnId, opts.turnId, nowMs);
        }
      } else if (this.deps.db) {
        const activeSituationActivities: string[] = [];
        const explicitSituationActivities: string[] = [];
        if (effectiveActivityHint) {
          activeSituationActivities.push(effectiveActivityHint);
          explicitSituationActivities.push(effectiveActivityHint);
        }
        if (activeActivityCtx?.slug && activeActivityCtx.slug !== effectiveActivityHint) {
          activeSituationActivities.push(activeActivityCtx.slug);
          explicitSituationActivities.push(activeActivityCtx.slug);
        }
        if (hasActiveMusic) activeSituationActivities.push("listening");
        if (perceptionSignals?.activities) {
          for (const a of perceptionSignals.activities) activeSituationActivities.push(a);
        }

        const timeSlot = computeSituationTimeSlot(nowMs, tz);
        const ambientRegion = cfg.perception?.ambient?.region ?? "CN";
        const calendarOverrides = loadCalendarOverridesSync(this.deps.dataDir);
        const dayType: "workday" | "offday" = isAmbientWorkday(
          localDay(nowMs, tz),
          ambientRegion,
          calendarOverrides,
        )
          ? "workday"
          : "offday";
        const slotZh =
          timeSlot === "late_night"
            ? "深夜"
            : timeSlot === "morning"
              ? "上午"
              : timeSlot === "afternoon"
                ? "下午"
                : "晚间";
        const situationContext: RecallSituationContext = {
          timeSlot,
          dayType,
          timeLabel: `${localWeekday(nowMs, tz)} ${localDateTime(nowMs, tz).slice(11)}（${slotZh} · ${dayType === "workday" ? "工作日" : "休息日"}）`,
          activities: Array.from(
            new Set(activeSituationActivities.map(normalizeLessonActivity).filter(Boolean)),
          ),
          ...(perceptionSignals?.perceptionSummary
            ? { perceptionSummary: perceptionSignals.perceptionSummary }
            : {}),
          ...(perceptionSignals?.perceptionTags && perceptionSignals.perceptionTags.length > 0
            ? { perceptionTags: perceptionSignals.perceptionTags }
            : {}),
        };

        const enabledMoodsList = cfg.recall?.lessons?.enabledMoods;
        const enabledSituationsList = cfg.recall?.lessons?.enabledSituations;
        const recalled = await recallMemories({
          db: this.deps.db,
          dataDir: this.deps.dataDir,
          index: this.deps.memoryIndex,
          clock: this.deps.clock,
          sessionId: this.activeState.sessionId,
          turnId: opts.turnId,
          query: recallQuery,
          recentTurns: opts.recentTurns,
          activityHint: effectiveActivityHint,
          activities: activeSituationActivities,
          situation: situationContext,
          explicitActivities: explicitSituationActivities,
          ...(Array.isArray(enabledMoodsList)
            ? { enabledLessonMoods: new Set(enabledMoodsList as LessonMood[]) }
            : {}),
          ...(Array.isArray(enabledSituationsList)
            ? { enabledLessonSituations: new Set(enabledSituationsList as LessonSituation[]) }
            : {}),
          embedding: this.deps.embedding,
          decisionClient: this.deps.decisionClient,
          promptsDir: this.deps.promptsDir,
          recallConfig: cfg.recall,
        });
        recallCount = recalled.items.length + (recalled.verbatimItems?.length ?? 0);
        lessonPins = recalled.lessonPins ?? [];
        let renderedBlock = recalled.renderedBlock;
        if (renderedBlock && recalled.items.length > 0 && this.deps.hubProvider?.buildRecallLinksContext) {
          try {
            const regularPaths = recalled.items
              .filter((i) => i.track !== "lesson_hint" && i.track !== "lesson_pin")
              .map((i) => i.path);
            const hubLinks =
              regularPaths.length > 0
                ? this.deps.hubProvider.buildRecallLinksContext(regularPaths)
                : null;
            if (hubLinks) {
              renderedBlock = renderedBlock.includes("</recalled_memories>")
                ? renderedBlock.replace("</recalled_memories>", `${hubLinks}\n</recalled_memories>`)
                : `${renderedBlock}\n${hubLinks}`;
            }
          } catch {
            // 架子反查失败不阻断召回
          }
        }
        if (renderedBlock) {
          ctxBlocks.push(renderedBlock);
        }
        if (opts.userEventId && !recalled.timedOut) {
          if (this.turnRecallCache.size >= 32) {
            const oldestKey = this.turnRecallCache.keys().next().value;
            if (oldestKey !== undefined) this.turnRecallCache.delete(oldestKey);
          }
          this.turnRecallCache.set(opts.userEventId, {
            sessionId: this.activeState.sessionId,
            query: recallQuery,
            activityHint: normalizedHint,
            sourceTurnId: opts.turnId,
            recallCount,
            renderedBlock,
            ...(lessonPins.length > 0 ? { lessonPins } : {}),
          });
        }
      } else {
        const hits = this.deps.memoryIndex.searchFts(recallQuery, 5);
        recallCount = hits.length;
        let renderedBlock: string | null = null;
        if (hits.length > 0) {
          const lines = hits.map(
            (h) =>
              `- ${h.path}（${vagueWhen(h.space === "episodes" ? h.createdAt : h.updatedAt, nowMs, tz)}）：${h.title}`,
          );
          renderedBlock = `<recalled_memories note="系统按当前话题检索到的历史笔记片段，仅供自然参考">\n${lines.join("\n")}\n</recalled_memories>`;
          if (this.deps.hubProvider?.buildRecallLinksContext) {
            try {
              const hubLinks = this.deps.hubProvider.buildRecallLinksContext(
                hits.map((h) => h.path),
              );
              if (hubLinks) {
                renderedBlock = renderedBlock.includes("</recalled_memories>")
                  ? renderedBlock.replace("</recalled_memories>", `${hubLinks}\n</recalled_memories>`)
                  : `${renderedBlock}\n${hubLinks}`;
              }
            } catch {
              // 架子反查失败不阻断召回
            }
          }
          ctxBlocks.push(renderedBlock);
        }
        if (opts.userEventId) {
          if (this.turnRecallCache.size >= 32) {
            const oldestKey = this.turnRecallCache.keys().next().value;
            if (oldestKey !== undefined) this.turnRecallCache.delete(oldestKey);
          }
          this.turnRecallCache.set(opts.userEventId, {
            sessionId: this.activeState.sessionId,
            query: recallQuery,
            activityHint: normalizedHint,
            sourceTurnId: opts.turnId,
            recallCount,
            renderedBlock,
          });
        }
      }
    }

    if (activeActivityCtx?.promptBlock) {
      ctxBlocks.push(activeActivityCtx.promptBlock);
    }

    // 条件模式提示
    if (await this.isGenesisMode()) {
      const genesis = await readPrompt(this.deps.promptsDir, "genesis.md");
      ctxBlocks.push(`<genesis_mode>\n${genesis.body}\n</genesis_mode>`);
    }
    if (opts.mode === "wake") {
      const wake = await readPrompt(this.deps.promptsDir, "wake.md", {
        wakeReason: opts.wakeReason ?? "定时心跳",
      });
      ctxBlocks.push(`<wake_mode>\n${wake.body}\n</wake_mode>`);
    }

    const chatCaps = this.getEffectiveChatCapabilities();
    const explicitDigestCaps = this.getExplicitDigestCapabilities();
    const imageSyncProxyCaps = this.getSyncProxyCapabilities("image");
    const audioSyncProxyCaps = this.getSyncProxyCapabilities("audio");
    const videoSyncProxyCaps = this.getSyncProxyCapabilities("video");

    const imageBlocks: ChatImageContent[] = [];
    const audioBlocks: ChatAudioContent[] = [];
    const videoBlocks: ChatVideoContent[] = [];
    const loadedMediaRefs: string[] = [];
    const modalityInjectedNotes: string[] = [];
    let unavailableAttachmentCount = 0;

    // 若 videoClip 携带原始视频 mediaHash，其备用抽帧由 video 分支按 direct / decompose 统一裁决，避免重复加载
    const videoOwnedFrames = new Set(
      opts.videoClip?.mediaHash && Array.isArray(opts.videoClip.frameHashes)
        ? opts.videoClip.frameHashes.map((h) => h.trim().toLowerCase())
        : [],
    );

    const pendingImages: ChatImageContent[] = [];
    if (opts.attachments && opts.attachments.length > 0) {
      for (const hash of opts.attachments) {
        const cleanHash = hash.trim().toLowerCase();
        if (videoOwnedFrames.has(cleanHash)) continue;
        if (!this.deps.media) {
          unavailableAttachmentCount += 1;
          continue;
        }
        const asset = await this.deps.media.readForLlm(cleanHash);
        if (!asset || asset.expired || !asset.mimeType.startsWith("image/")) {
          unavailableAttachmentCount += 1;
          continue;
        }
        loadedMediaRefs.push(`media:${cleanHash}`);
        pendingImages.push({
          type: "image",
          data: asset.base64,
          mimeType: asset.mimeType,
        });
      }
    }
    const hasActivityImages = Boolean(activeActivityCtx?.images && activeActivityCtx.images.length > 0);
    if (hasActivityImages) {
      pendingImages.push(...activeActivityCtx!.images!);
    }
    const hasVisualAttachments =
      (Array.isArray(opts.attachments) && opts.attachments.length > 0) || Boolean(opts.videoClip);
    const wantsAudioProcessing = Boolean(
      opts.voiceClip &&
        this.deps.media &&
        (opts.voiceClip.source === "system_audio" || !opts.userText.trim()),
    );
    const storedUserEv = opts.userEventId
      ? this.deps.events.getById(opts.userEventId)
      : null;
    const existingAttachmentDigest =
      storedUserEv?.metadata &&
      typeof storedUserEv.metadata.attachmentDigest === "string" &&
      storedUserEv.metadata.attachmentDigest.trim().length > 0
        ? storedUserEv.metadata.attachmentDigest.trim()
        : null;
    const isPureImageTurn = Boolean(
      opts.userEventId &&
        !hasActivityImages &&
        !opts.videoClip &&
        !wantsAudioProcessing &&
        loadedMediaRefs.length > 0,
    );
    const isPureVideoTurn = Boolean(
      opts.userEventId &&
        !hasActivityImages &&
        !wantsAudioProcessing &&
        (!opts.attachments ||
          opts.attachments.every((h) => videoOwnedFrames.has(h.trim().toLowerCase()))),
    );

    if (pendingImages.length > 0) {
      const imgResolution = await executeModalityRoute(
        {
          modality: "image",
          mimeType: pendingImages[0]!.mimeType,
          images: pendingImages,
          mediaRefs: loadedMediaRefs,
          contextHint: opts.userText ? redactSecrets(opts.userText).text : undefined,
        },
        {
          chatCapabilities: chatCaps,
          syncProxyCapabilities: imageSyncProxyCaps,
          explicitDigestCapabilities: explicitDigestCaps,
          summaryHandlers: {
            summarizeImage: async (req) => {
              if (isPureImageTurn) {
                if (existingAttachmentDigest) return existingAttachmentDigest;
                const job = this.scheduleAttachmentDigest({
                  eventId: opts.userEventId!,
                  attachments: opts.attachments,
                  userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
                });
                if (job) {
                  return await this.awaitJobOrAbort(job, opts.signal);
                }
              }
              const summary = await this.summarizeImagesForSyncProxy(req);
              if (summary && isPureImageTurn) {
                const doneEv = this.deps.events.setAttachmentDigestState(opts.userEventId!, {
                  status: "done",
                  digest: summary,
                });
                if (doneEv) this.deps.onAttachmentDigestUpdated?.(doneEv);
              }
              return summary;
            },
          },
          promptsDir: this.deps.promptsDir,
          signal: opts.signal,
        },
      );
      imageBlocks.push(...imgResolution.images);
      if (imgResolution.injectedText) {
        modalityInjectedNotes.push(imgResolution.injectedText);
      }
    }

    // Spec 11 Phase 4：若 videoClip 附带原生视频 mediaHash，统一走 ModalityRouter 的 direct vs decompose 双路线
    let videoDirectNote = "";
    let hasAttachedVideoKeyframes = Boolean(
      opts.videoClip && !opts.videoClip.mediaHash && imageBlocks.length > 0,
    );
    if (opts.videoClip?.mediaHash && this.deps.media) {
      const cleanVidHash = opts.videoClip.mediaHash.trim().toLowerCase();
      const vidAsset = await this.deps.media.readForLlm(cleanVidHash);
      const keyframes: Array<{ mimeType: string; base64: string }> = [];
      const frameRefs: string[] = [];
      for (const fh of opts.videoClip.frameHashes ?? []) {
        const cleanFh = fh.trim().toLowerCase();
        const frameAsset = await this.deps.media.readForLlm(cleanFh);
        if (frameAsset && !frameAsset.expired && frameAsset.mimeType.startsWith("image/")) {
          keyframes.push({ mimeType: frameAsset.mimeType, base64: frameAsset.base64 });
          frameRefs.push(`media:${cleanFh}`);
        }
      }
      if ((vidAsset && !vidAsset.expired) || keyframes.length > 0) {
        const vidRes = await executeModalityRoute(
          {
            modality: "video",
            mediaHash: cleanVidHash,
            mediaRefs: frameRefs.length > 0 ? frameRefs : [`media:${cleanVidHash}`],
            mimeType: opts.videoClip.mimeType?.trim() || vidAsset?.mimeType || "video/mp4",
            base64: vidAsset && !vidAsset.expired ? vidAsset.base64 : undefined,
            durationSec: opts.videoClip.durationSec,
            keyframes,
            contextHint: opts.userText ? redactSecrets(opts.userText).text : undefined,
          },
          {
            chatCapabilities: chatCaps,
            syncProxyCapabilities: videoSyncProxyCaps,
            explicitDigestCapabilities: explicitDigestCaps,
            summaryHandlers: {
              summarizeImage: async (req) => {
                if (isPureVideoTurn) {
                  if (existingAttachmentDigest) return existingAttachmentDigest;
                  const job = this.scheduleAttachmentDigest({
                    eventId: opts.userEventId!,
                    videoClip: opts.videoClip,
                    userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
                  });
                  if (job) {
                    return await this.awaitJobOrAbort(job, opts.signal);
                  }
                }
                const summary = await this.summarizeImagesForSyncProxy(req);
                if (summary && isPureVideoTurn) {
                  const doneEv = this.deps.events.setAttachmentDigestState(opts.userEventId!, {
                    status: "done",
                    digest: summary,
                  });
                  if (doneEv) this.deps.onAttachmentDigestUpdated?.(doneEv);
                }
                return summary;
              },
              summarizeAudio: (req) => this.summarizeAudioForSyncProxy(req),
              summarizeVideo: this.deps.mediaDigestClient
                ? async (req) => {
                    if (isPureVideoTurn) {
                      if (existingAttachmentDigest) return existingAttachmentDigest;
                      const job = this.scheduleAttachmentDigest({
                        eventId: opts.userEventId!,
                        videoClip: opts.videoClip,
                        userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
                      });
                      if (job) {
                        return await this.awaitJobOrAbort(job, opts.signal);
                      }
                    }
                    const summary = await this.deps.mediaDigestClient!.summarizeVideo(
                      req,
                      "foreground",
                    );
                    if (summary && isPureVideoTurn) {
                      const doneEv = this.deps.events.setAttachmentDigestState(
                        opts.userEventId!,
                        {
                          status: "done",
                          digest: summary,
                        },
                      );
                      if (doneEv) this.deps.onAttachmentDigestUpdated?.(doneEv);
                    }
                    return summary;
                  }
                : undefined,
            },
            promptsDir: this.deps.promptsDir,
            signal: opts.signal,
          },
        );
        videoBlocks.push(...vidRes.videos);
        imageBlocks.push(...vidRes.images);
        audioBlocks.push(...vidRes.audios);
        hasAttachedVideoKeyframes = vidRes.mode === "decompose" && vidRes.images.length > 0;
        if (vidRes.mode === "direct" && vidRes.injectedText) {
          videoDirectNote = vidRes.injectedText;
        } else if (vidRes.injectedText) {
          modalityInjectedNotes.push(vidRes.injectedText);
        }
      }
    }

    let currentAudioDigest: string | null = null;
    if (wantsAudioProcessing && opts.voiceClip && this.deps.media) {
      const existingAudioDigest = !hasVisualAttachments ? existingAttachmentDigest : null;

      const audioAsset = await this.deps.media.readForLlm(opts.voiceClip.mediaHash);
      if (audioAsset && !audioAsset.expired && audioAsset.mimeType.startsWith("audio/")) {
        const rawMime = (opts.voiceClip.mimeType?.trim() || audioAsset.mimeType).toLowerCase();
        const audioRes = await executeModalityRoute(
          {
            modality: "audio",
            mediaHash: opts.voiceClip.mediaHash,
            mimeType: rawMime,
            base64: audioAsset.base64,
            durationSec: opts.voiceClip.durationSec,
            audioSource: opts.voiceClip.source,
            contextHint: opts.userText ? redactSecrets(opts.userText).text : undefined,
          },
          {
            chatCapabilities: chatCaps,
            syncProxyCapabilities: audioSyncProxyCaps,
            explicitDigestCapabilities: explicitDigestCaps,
            summaryHandlers: {
              summarizeAudio: async (req) => {
                if (existingAudioDigest) return existingAudioDigest;
                // 纯音频有事件 ID 且后台显式 digest 正在运行或可复用时，复用同一后台摘要任务防双倍调用
                if (opts.userEventId && !hasVisualAttachments && this.isExplicitAudioDigestAvailable()) {
                  const job = this.scheduleAttachmentDigest({
                    eventId: opts.userEventId,
                    voiceClip: opts.voiceClip,
                    userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
                  });
                  if (job) {
                    return await this.awaitJobOrAbort(job, opts.signal);
                  }
                }
                const summary = await this.summarizeAudioForSyncProxy(req);
                if (summary && opts.userEventId && !hasVisualAttachments) {
                  const doneEv = this.deps.events.setAttachmentDigestState(opts.userEventId, {
                    status: "done",
                    digest: summary,
                  });
                  if (doneEv) this.deps.onAttachmentDigestUpdated?.(doneEv);
                }
                return summary;
              },
            },
            promptsDir: this.deps.promptsDir,
            signal: opts.signal,
          },
        );
        if (audioRes.mode === "direct" && audioRes.audios.length > 0) {
          audioBlocks.push(...audioRes.audios);
        } else if (audioRes.mode === "sync_digest" && audioRes.digestText) {
          currentAudioDigest = audioRes.digestText;
        } else if (existingAudioDigest) {
          currentAudioDigest = existingAudioDigest;
        } else if (audioRes.injectedText) {
          modalityInjectedNotes.push(audioRes.injectedText);
        }
      } else if (existingAudioDigest) {
        currentAudioDigest = existingAudioDigest;
      }
    }

    const textWithVoice = this.formatUserTextWithVoice(
      opts.userText,
      opts.voiceClip,
      currentAudioDigest,
    );
    const displayUserText = this.formatUserTextWithSticker(textWithVoice, opts.stickerId);
    const videoNote = videoDirectNote
      ? videoDirectNote
      : opts.videoClip && hasAttachedVideoKeyframes
        ? `[附带了一段约 ${Math.max(1, Math.round(opts.videoClip.durationSec))} 秒的短视频，以下是按时间提取的画面帧]`
        : "";
    const mediaRefNote =
      loadedMediaRefs.length > 0 ? `[图片引用: ${loadedMediaRefs.join(", ")}]` : "";
    const audioRefNote =
      opts.voiceClip?.mediaHash && /^[a-f0-9]{64}$/i.test(opts.voiceClip.mediaHash.trim())
        ? audioBlocks.length > 0
          ? `[附带了音频原声，可直接聆听：media:${opts.voiceClip.mediaHash.trim().toLowerCase()}]`
          : `[音频引用: media:${opts.voiceClip.mediaHash.trim().toLowerCase()}]`
        : "";
    const unavailableNote =
      unavailableAttachmentCount > 0 ? `[附带了 ${unavailableAttachmentCount} 张图片，暂无法读取]` : "";
    const userShareImages = Array.isArray(opts.userShare?.images)
      ? opts.userShare.images.filter((s) => s.trim().length > 0)
      : [];
    const userShareImageNote =
      userShareImages.length > 0 ? `\n[附带图片引用: ${userShareImages.join(", ")}]` : "";
    const userShareBlock = opts.userShare?.content?.trim()
      ? `[${userLabel}从抽屉取出《${opts.userShare.title || "未命名便签"}》一次性递给你看这一次（原件仍留在对方抽屉）]\n${opts.userShare.content.trim()}${userShareImageNote}`
      : "";
    const pinnedLessonsBlock = renderPinnedLessonsBlock(lessonPins);
    const topText = [
      (opts.turnEnvelope ?? opts.timeHint)?.trim() ?? "",
      pinnedLessonsBlock,
      displayUserText,
      userShareBlock,
      videoNote,
      ...modalityInjectedNotes,
      mediaRefNote,
      audioRefNote,
      unavailableNote,
    ]
      .filter((s) => s.trim().length > 0)
      .join("\n");

    const runtimeBlock = `<runtime_context>\n${ctxBlocks.join("\n")}\n</runtime_context>`;
    let styleAnchorBlock = "";
    if ((opts.mode === "chat" || activeActivityCtx?.slug === "cinema") && cfg.dynamicStyleAnchor) {
      const customAnchorRaw = await readOptionalMemoryFile(
        this.deps.dataDir,
        "core/style_anchor.md",
      );
      const rawBody = customAnchorRaw ? stripFrontmatter(customAnchorRaw).trim() : "";
      const body = rawBody ? Array.from(rawBody).slice(0, STYLE_ANCHOR_MAX_CHARS).join("") : "";
      if (body) {
        styleAnchorBlock = `\n\n<style_anchor>\n${body}\n</style_anchor>`;
      }
    }
    const fullText = topText
      ? `${topText}\n\n${runtimeBlock}${styleAnchorBlock}`
      : `${runtimeBlock}${styleAnchorBlock}`;
    const mediaBlocks: Array<ChatImageContent | ChatAudioContent | ChatVideoContent> = [
      ...imageBlocks,
      ...audioBlocks,
      ...videoBlocks,
    ];
    const content: ChatUserContent =
      mediaBlocks.length > 0 ? [{ type: "text", text: fullText }, ...mediaBlocks] : fullText;
    return {
      content,
      injectedDoorNoteMaxId,
      deliveredDueKeys,
      recallCount,
      lessonPins,
      ...(activeActivityCtx?.snapshot ? { activitySnapshot: activeActivityCtx.snapshot } : {}),
    };
  }

  /**
   * Layer 2（一次性固化进 `<turn_event>`）：收集上一轮以来的所有一次性增量事件。
   * 仅收集与格式化，不推进游标；游标与基线快照须在非静默轮次成功落盘后推进。
   */
  private async collectTurnDeltaItems(opts: {
    nowMs: number;
    tz: string;
    userLabel: string;
  }): Promise<{
    items: string[];
    injectedNoticeMaxId: string | null;
    injectedDeskMaxUpdatedAt: number | null;
    injectedHubMaxUpdatedAt: number | null;
    injectedDrawerTitlesMaxUpdatedAt: number | null;
    injectedHousePresenceMaxUpdatedAt: number | null;
    pendingBaselineSnapshot: SessionBaselineSnapshot | null;
    consumedPrefixDeltaEntries: Array<[string, string]>;
    pendingAnnouncedStateLongTerm: { set: true; value: string | null } | null;
  }> {
    const { nowMs, tz, userLabel } = opts;
    const cfg = this.deps.getConfig();
    const items: string[] = [];

    // 1. 同屋在场感（house_presence）增量
    let injectedHousePresenceMaxUpdatedAt: number | null = null;
    const housePresenceBookProgress = new Map<string, "doing" | "done">();
    if (this.deps.housePresenceProvider?.renderDeltaLines) {
      const hpSeenRaw = this.deps.events.getCursor("house_presence_seen_at");
      const hpSeenAtMs = hpSeenRaw ? Number(hpSeenRaw) || 0 : 0;
      try {
        const hpDelta = this.deps.housePresenceProvider.renderDeltaLines(hpSeenAtMs, tz);
        for (const ln of hpDelta.lines) items.push(ln);
        if (hpDelta.bookProgressItems) {
          for (const [itemId, status] of hpDelta.bookProgressItems) {
            housePresenceBookProgress.set(itemId, status);
          }
        }
        injectedHousePresenceMaxUpdatedAt = hpDelta.maxUpdatedAt;
      } catch {
        // ignore
      }
    }

    // 2. 系统事实（events_notice：拆封、已读分享、书房批注、门缝纸条已读等）
    let injectedNoticeMaxId: string | null = null;
    const noticedHubNoteIds = new Set<string>();
    const unnoticedEvents = this.deps.events.listUnnoticedEvents(20);
    if (unnoticedEvents.length > 0) {
      injectedNoticeMaxId = unnoticedEvents[unnoticedEvents.length - 1]!.id;
      for (const ev of unnoticedEvents) {
        const when = vagueMomentWhen(ev.createdAt, nowMs, tz, { recentAsJustNow: true });
        const meta = ev.metadata ?? {};
        const title = typeof meta.title === "string" ? meta.title : "";
        if (ev.kind === "privacy.peeked") {
          items.push(`${userLabel}在${when}拆封查看了上锁抽屉中的「${title || ev.content}」`);
        } else if (ev.kind === "share.opened") {
          items.push(`${userLabel}在${when}打开阅读了你分享的「${title || ev.content}」`);
        } else if (ev.kind === "hub.note.opened") {
          const itemTitle =
            typeof meta.itemTitle === "string" && meta.itemTitle.trim()
              ? `《${meta.itemTitle.trim()}》`
              : "架上作品";
          const anchor =
            typeof meta.anchorLabel === "string" && meta.anchorLabel.trim()
              ? `（${meta.anchorLabel.trim()}）`
              : "";
          items.push(`${userLabel}在${when}拆阅了你在${itemTitle}${anchor}的剧透折叠批注`);
        } else if (ev.kind === "hub.note.added") {
          if (typeof meta.noteId === "string" && meta.noteId.trim()) {
            noticedHubNoteIds.add(meta.noteId.trim());
          }
          const itemTitle =
            typeof meta.itemTitle === "string" && meta.itemTitle.trim()
              ? `《${meta.itemTitle.trim()}》`
              : "架上作品";
          const anchor =
            typeof meta.anchorLabel === "string" && meta.anchorLabel.trim()
              ? `（${meta.anchorLabel.trim()}）`
              : "";
          const repliedToResident = meta.repliedToActor === "resident";
          const locked = meta.lockedForResident === true;
          const excerpt =
            !locked && typeof meta.bodyExcerpt === "string" && meta.bodyExcerpt.trim()
              ? `：「${meta.bodyExcerpt.trim()}」`
              : "";
          if (locked) {
            items.push(
              repliedToResident
                ? `${userLabel}在${when}回复了你在${itemTitle}${anchor}的批注（超出你当前进度，防剧透已折叠）`
                : `${userLabel}在${when}在${itemTitle}${anchor}留了一条新批注（超出你当前进度，防剧透已折叠）`,
            );
          } else {
            items.push(
              repliedToResident
                ? `${userLabel}在${when}回复了你在${itemTitle}${anchor}的批注${excerpt}`
                : `${userLabel}在${when}在${itemTitle}${anchor}留了一条新批注${excerpt}`,
            );
          }
        } else if (ev.kind === "door_note.opened") {
          const excerpt =
            typeof meta.excerpt === "string" && meta.excerpt.trim()
              ? `（「${meta.excerpt.trim()}」）`
              : "";
          items.push(`${userLabel}在${when}拆阅了你留在门缝下的纸条${excerpt}`);
        } else if (ev.kind === "music.listen_together") {
          const esc = (s: string) => s.replace(/\r?\n+/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;").trim();
          const enabled = meta.listenTogether === true;
          const trackTitleRaw = typeof meta.trackTitle === "string" ? esc(meta.trackTitle) : "";
          const trackTitle = trackTitleRaw ? `（正在放《${trackTitleRaw}》）` : "";
          items.push(
            enabled
              ? `${userLabel}在${when}打开了唱片机「一起听」，把另一只耳机递给了你${trackTitle}`
              : `${userLabel}在${when}收起了唱片机「一起听」`,
          );
        } else if (ev.kind === "music.relay_queued") {
          const esc = (s: string) => s.replace(/\r?\n+/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;").trim();
          const trackTitleRaw = typeof meta.trackTitle === "string" ? esc(meta.trackTitle) : "";
          const trackTitle = trackTitleRaw ? `《${trackTitleRaw}》` : "一首歌";
          const artistRaw = typeof meta.artist === "string" ? esc(meta.artist) : "";
          const artist = artistRaw ? `${artistRaw} - ` : "";
          const noteRaw = typeof meta.note === "string" ? esc(meta.note) : "";
          const note = noteRaw ? `（附言：「${noteRaw}」）` : "";
          items.push(`${userLabel}在${when}往一起听接力队列的下一首悄悄排了 ${artist}${trackTitle}${note}`);
        } else {
          items.push(`（${when}）${ev.content}`);
        }
      }
    }

    // 3. 共享书桌用户变动增量
    let injectedDeskMaxUpdatedAt: number | null = null;
    if (this.deps.spaceProvider) {
      const seenCursorRaw = this.deps.events.getCursor("desk_seen_at");
      const seenAtMs = seenCursorRaw ? Number(seenCursorRaw) || 0 : 0;
      const deskDelta = await this.deps.spaceProvider
        .buildDeskDelta(seenAtMs)
        .catch(() => ({ lines: [], maxUserUpdatedAt: null }));
      for (const ln of deskDelta.lines) items.push(ln);
      injectedDeskMaxUpdatedAt = deskDelta.maxUserUpdatedAt;
    }

    // 4. 活动中心（书房/影单）用户变动增量（跳过已在 events_notice 播报过的同条批注与同轮屋内近况已报过的书架进度）
    let injectedHubMaxUpdatedAt: number | null = null;
    if (this.deps.hubProvider) {
      const hubSeenRaw = this.deps.events.getCursor("hub_seen_at");
      const hubSeenAtMs = hubSeenRaw ? Number(hubSeenRaw) || 0 : 0;
      try {
        const deltaOpts: {
          excludeNoteIds?: ReadonlySet<string>;
          excludeBookProgressItems?: ReadonlyMap<string, "doing" | "done">;
        } = {};
        if (noticedHubNoteIds.size > 0) deltaOpts.excludeNoteIds = noticedHubNoteIds;
        if (housePresenceBookProgress.size > 0) {
          deltaOpts.excludeBookProgressItems = housePresenceBookProgress;
        }
        const hubDelta = this.deps.hubProvider.buildDelta(
          hubSeenAtMs,
          Object.keys(deltaOpts).length > 0 ? deltaOpts : undefined,
        );
        for (const ln of hubDelta.lines) items.push(ln);
        injectedHubMaxUpdatedAt = hubDelta.maxUserUpdatedAt;
      } catch {
        // ignore
      }
    }

    // 5. 对方抽屉新露出或更新开放标题
    let injectedDrawerTitlesMaxUpdatedAt: number | null = null;
    if (this.deps.spaceProvider?.buildVisibleUserDrawerTitlesContext) {
      const drawerTitlesSeenRaw = this.deps.events.getCursor("user_drawer_titles_seen_at");
      const drawerTitlesSeenAtMs = drawerTitlesSeenRaw ? Number(drawerTitlesSeenRaw) || 0 : 0;
      const drawerTitleCtx = await this.deps.spaceProvider
        .buildVisibleUserDrawerTitlesContext(drawerTitlesSeenAtMs)
        .catch(() => ({ block: "", maxUpdatedAt: null }));
      if (drawerTitleCtx.block.trim()) {
        items.push(drawerTitleCtx.block.trim());
      }
      injectedDrawerTitlesMaxUpdatedAt = drawerTitleCtx.maxUpdatedAt;
    }

    // 6. Layer 1 基线盘中漂移（跨午夜或外部修改 state / dates / status）
    let pendingBaselineSnapshot: SessionBaselineSnapshot | null = null;
    if (this.sessionBaselineSnapshot) {
      const snap = this.sessionBaselineSnapshot;
      const today = localDay(nowMs, tz);
      const crossedMidnight = today !== snap.localDay;
      const rawCoreState = await readOptionalMemoryFile(this.deps.dataDir, "core/state.md");
      const curShortTerm = rawCoreState ? (splitStateMarkdown(rawCoreState, today).shortTerm ?? "") : "";
      const rawCoreDates = await readOptionalMemoryFile(this.deps.dataDir, "core/dates.md");
      const curUpcomingBlock = rawCoreDates ? renderUpcomingDatesBlock(rawCoreDates, today, 7) : null;
      const curUpcomingDates = curUpcomingBlock
        ? stripUpcomingDatesWrapper(curUpcomingBlock)
        : "";
      const curUserStatusKey = `${cfg.userStatus?.undisturbed ? "1" : "0"}|${cfg.userStatus?.moodText ?? ""}`;
      const curResidentMood = cfg.residentStatus?.moodText ?? cfg.door.note ?? null;
      const curResidentStatusKey = `${curResidentMood ?? ""}`;

      let drifted = crossedMidnight;
      if (curShortTerm !== snap.shortTermState) {
        drifted = true;
        const inlineShortTerm = formatShortTermStateInline(curShortTerm);
        items.push(
          inlineShortTerm
            ? `${crossedMidnight ? "跨日短期状态更新" : "短期状态已更新"}：${clipCodePoints(inlineShortTerm, 240)}`
            : crossedMidnight
              ? "跨日短期状态已清空"
              : "短期状态已清空",
        );
      }
      if (curUpcomingDates !== snap.upcomingDates) {
        drifted = true;
        items.push(
          curUpcomingDates
            ? `${crossedMidnight ? "跨日近期纪念日更新" : "近期纪念日已更新"}：${clipCodePoints(curUpcomingDates.replace(/\s+/g, " "), 240)}`
            : crossedMidnight
              ? "跨日近期纪念日已清空"
              : "近期纪念日已清空",
        );
      }
      if (curUserStatusKey !== snap.userStatusKey) {
        drifted = true;
        const parts: string[] = [];
        if (cfg.userStatus?.undisturbed) parts.push("开着勿扰");
        if (cfg.userStatus?.moodText) parts.push(`心绪「${cfg.userStatus.moodText}」`);
        items.push(
          parts.length > 0
            ? `${userLabel}更新了状态：${parts.join("；")}`
            : `${userLabel}清空了状态`,
        );
      }
      if (curResidentStatusKey !== snap.residentStatusKey) {
        drifted = true;
        items.push(
          curResidentMood
            ? `我当前的个签已更新为：「${curResidentMood}」`
            : "我已清空左上角个签",
        );
      }
      if (drifted) {
        pendingBaselineSnapshot = {
          localDay: today,
          shortTermState: curShortTerm,
          upcomingDates: curUpcomingDates,
          userStatusKey: curUserStatusKey,
          residentStatusKey: curResidentStatusKey,
        };
      }
    }

    // 7. 盘中 Static Prefix 变更（stickers / core 文件）按行 diff 一次性播报后消费
    const consumedPrefixDeltaEntries: Array<[string, string]> = [];
    let pendingAnnouncedStateLongTerm: { set: true; value: string | null } | null = null;
    if (this.prefixDelta.size > 0) {
      for (const [rel, body] of this.prefixDelta.entries()) {
        consumedPrefixDeltaEntries.push([rel, body]);
        if (rel === "core/state.md") {
          pendingAnnouncedStateLongTerm = { set: true, value: this.prefixDeltaStateLongTerm };
        }
        const summary = formatPrefixDeltaSummary(this.lastAnnouncedPrefixBodies.get(rel), body, 280);
        if (rel === "stickers") {
          items.push(`贴纸库已更新：${summary}`);
        } else {
          items.push(`核心记忆 ${rel} 已更新：${summary}`);
        }
      }
    }

    return {
      items,
      injectedNoticeMaxId,
      injectedDeskMaxUpdatedAt,
      injectedHubMaxUpdatedAt,
      injectedDrawerTitlesMaxUpdatedAt,
      injectedHousePresenceMaxUpdatedAt,
      pendingBaselineSnapshot,
      consumedPrefixDeltaEntries,
      pendingAnnouncedStateLongTerm,
    };
  }

  /**
   * 同步收尾并切新 sessionId（必须在 turnMutex 内调用）：
   * - runWrapup=true 时先同步排空旧段 daily_wrapup（广播 wrapping 状态供前端提示「正在收拢这段记忆…」）；
   * - 整理失败时不硬切 sessionId 防失忆；整理成功后持久化 fresh 新段并清空 Static Prefix / 用量水位。
   */
  private async performRollover(opts: {
    reason: RolloverReason;
    runWrapup: boolean;
    cutoffSeq?: number | null;
  }): Promise<RolloverResult> {
    const oldSessionId = this.activeState.sessionId;
    const cutoffSeq =
      opts.cutoffSeq !== undefined
        ? opts.cutoffSeq
        : (this.deps.events.getLatestChatEvent()?.seq ?? null);

    if (opts.runWrapup && this.deps.onBeforeRollover) {
      this.rolloverInProgress = true;
      this.deps.onRolloverStatus?.({
        phase: "wrapping",
        reason: opts.reason,
        oldSessionId,
      });
      try {
        const hotSession =
          opts.reason === "overflow"
            ? null
            : await this.buildHotTidySessionContext({ maxSeq: cutoffSeq });
        const wrapRes = await this.deps.onBeforeRollover({
          oldSessionId,
          reason: opts.reason,
          cutoffSeq,
          ...(this.queuedUserEventIds.size > 0
            ? { excludeEventIds: new Set(this.queuedUserEventIds) }
            : {}),
          hotSession,
        });
        if (!wrapRes.ok) {
          this.rolloverInProgress = false;
          const message = wrapRes.error || "整理记忆失败，暂保留当前对话段";
          this.deps.onRolloverStatus?.({
            phase: "error",
            reason: opts.reason,
            oldSessionId,
            message,
          });
          return {
            ok: false,
            oldSessionId,
            newSessionId: oldSessionId,
            wrapped: false,
            error: message,
          };
        }
      } catch (err) {
        this.rolloverInProgress = false;
        const message = err instanceof Error ? err.message || "整理记忆失败" : "整理记忆失败";
        this.deps.onRolloverStatus?.({
          phase: "error",
          reason: opts.reason,
          oldSessionId,
          message,
        });
        return {
          ok: false,
          oldSessionId,
          newSessionId: oldSessionId,
          wrapped: false,
          error: message,
        };
      }
    }

    const newSessionId = ulid(this.deps.clock.now());
    this.activeState = {
      sessionId: newSessionId,
      fresh: true,
      carryOverUntilSeq: cutoffSeq,
      continuity: null,
      sessionBaseline: null,
      sessionBaselineSnapshot: null,
    };
    this.deps.events.setActiveSessionState(this.activeState);
    this.resetStaticPrefixCache();
    this.prefixDelta.clear();
    this.historyUserContentCache.clear();
    this.historyToolResultCache.clear();
    this.turnRecallCache.clear();
    this.lastUsedTokens = 0;
    this.needsLegacyContinuity = false;
    this.rolloverInProgress = false;

    this.deps.onRollover?.(oldSessionId, newSessionId);
    this.deps.onRolloverStatus?.({
      phase: "done",
      reason: opts.reason,
      oldSessionId,
      newSessionId,
      contextUsage: this.getContextUsage(),
    });
    return {
      ok: true,
      oldSessionId,
      newSessionId,
      wrapped: opts.runWrapup,
    };
  }

  private getEffectiveChatCapabilities(): ResolvedModelCapabilities {
    if (this.deps.chatModel.capabilities) {
      return this.deps.chatModel.capabilities;
    }
    const configured = resolveConfiguredSlotCapabilities(this.deps.getConfig(), "chat", {
      catalog: this.deps.modelCatalog,
      probeCache: this.deps.probeCache,
      explicitOnly: true,
    });
    if (configured) return configured;
    return synthesizeLegacyCapabilities({
      supportsImage: true,
      supportsAudio: Boolean(this.deps.chatModel.supportsAudioInput),
      supportsVideo: false,
    });
  }

  private getExplicitDigestCapabilities(): ResolvedModelCapabilities | null {
    const cfg = this.deps.getConfig();
    if (this.deps.forceDigestModel && this.deps.digestModel) {
      return (
        this.deps.digestModel.capabilities ??
        synthesizeLegacyCapabilities({
          supportsImage: true,
          supportsAudio: Boolean(this.deps.digestModel.supportsAudioInput),
          supportsVideo: false,
        })
      );
    }
    return resolveConfiguredSlotCapabilities(cfg, "digest", {
      catalog: this.deps.modelCatalog,
      probeCache: this.deps.probeCache,
      explicitOnly: true,
    });
  }

  private getSyncProxyCapabilities(modality: MediaModality): ResolvedModelCapabilities | null {
    if (this.deps.mediaDigestClient) {
      const caps = this.deps.mediaDigestClient.getCapabilities(modality, "foreground");
      if (caps) return caps;
    }
    if (modality === "image" && this.deps.forceDigestModel && this.deps.digestModel) {
      return (
        this.deps.digestModel.capabilities ??
        synthesizeLegacyCapabilities({ supportsImage: true })
      );
    }
    if (modality === "audio" && this.deps.audioDigestClient) {
      const ok = this.deps.audioDigestClient.canSummarize
        ? this.deps.audioDigestClient.canSummarize()
        : true;
      if (ok) return synthesizeLegacyCapabilities({ supportsAudio: true });
    }
    const cfg = this.deps.getConfig();
    for (const slotName of ["digest", "memory_task"] as const) {
      const caps = resolveConfiguredSlotCapabilities(cfg, slotName, {
        catalog: this.deps.modelCatalog,
        probeCache: this.deps.probeCache,
        explicitOnly: true,
      });
      if (caps && caps[modality].status === "supported") {
        return caps;
      }
    }
    return null;
  }

  private async summarizeImagesForSyncProxy(req: {
    images: ChatImageContent[];
    contextHint?: string;
    isVideoKeyframes?: boolean;
    durationSec?: number;
    signal?: AbortSignal;
  }): Promise<string | null> {
    if (this.deps.mediaDigestClient) {
      return this.deps.mediaDigestClient.summarizeImage(
        {
          images: req.images,
          contextHint: req.contextHint,
          isVideoKeyframes: req.isVideoKeyframes,
          durationSec: req.durationSec,
          timeoutMs: this.deps.digestTimeoutMs,
          signal: req.signal,
        },
        "foreground",
      );
    }
    if (!this.deps.digestModel || req.images.length === 0) return null;
    try {
      let text = "";
      for await (const chunk of this.deps.digestModel.stream({
        systemPrompt: "请用中文客观简洁概括图片内容（1-3句，不超过200字），不要角色扮演或使用第一人称。",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: req.contextHint
                  ? `用户附言（仅供参考）：${req.contextHint}\n请客观概括所附图片画面内容。`
                  : "请客观概括所附图片画面内容。",
              },
              ...req.images,
            ],
            timestamp: Date.now(),
          },
        ],
        tools: [],
        maxTokens: 512,
        thinkingLevel: "off",
        signal: req.signal,
      })) {
        if (req.signal?.aborted || chunk.type === "error") return null;
        if (chunk.type === "text_delta") text += chunk.delta;
      }
      const cleaned = redactSecrets(text.replace(/\s+/g, " ").trim()).text;
      return cleaned || null;
    } catch {
      return null;
    }
  }

  private async summarizeAudioForSyncProxy(req: {
    audioBase64: string;
    mimeType: string;
    durationSec: number;
    source?: "mic" | "system_audio" | "music_track";
    mode?: "clip" | "music_full";
    trackLabel?: string;
    userText?: string;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const client = this.deps.mediaDigestClient ?? this.deps.audioDigestClient;
    if (!client) return null;
    return client.summarizeAudio({
      ...req,
      timeoutMs: this.deps.digestTimeoutMs,
    });
  }

  /**
   * 后台异步音频摘要是否可用（严格对齐 Spec 11 §4.1：要求显式配置 slots.digest 或测试显式注入，绝不回落 chat）
   */
  private isExplicitAudioDigestAvailable(): boolean {
    if (this.deps.mediaDigestClient) {
      return this.deps.mediaDigestClient.canSummarizeModality("audio", "background");
    }
    const client = this.deps.audioDigestClient;
    if (!client) return false;
    return client.canSummarize ? client.canSummarize() : true;
  }

  /** 检查显式后台视频摘要能力是否可用（绝不回落至 chat） */
  private isExplicitVideoDigestAvailable(): boolean {
    return Boolean(this.deps.mediaDigestClient?.canSummarizeModality("video", "background"));
  }

  /** 在不取消后台摘要落盘的前提下，让当前轮等待响应中止/编辑信号，防止卡死 turnMutex */
  private awaitJobOrAbort<T>(job: Promise<T>, signal?: AbortSignal): Promise<T | null> {
    if (!signal) return job;
    if (signal.aborted) return Promise.resolve(null);
    return new Promise<T | null>((resolve) => {
      const onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
      job.then(
        (val) => {
          signal.removeEventListener("abort", onAbort);
          resolve(val);
        },
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve(null);
        },
      );
    });
  }

  /** 当前是否具备可运行的附件摘要槽位（区分视觉/音频能力，严格遵循显式 digest 边界，绝不回落 chat） */
  canRunAttachmentDigest(opts?: { hasVisual?: boolean; hasAudio?: boolean }): boolean {
    if (!this.deps.media) return false;
    const explicitDigestCaps = this.getExplicitDigestCapabilities();
    const visualConfigured = Boolean(
      this.deps.digestModel &&
        (this.deps.forceDigestModel ||
          (isDigestSlotConfigured(this.deps.getConfig()) &&
            (!explicitDigestCaps || explicitDigestCaps.image.status !== "unsupported"))),
    );
    if (opts && (opts.hasVisual !== undefined || opts.hasAudio !== undefined)) {
      const canVisual =
        Boolean(opts.hasVisual) && (visualConfigured || this.isExplicitVideoDigestAvailable());
      const canAudio = Boolean(opts.hasAudio) && this.isExplicitAudioDigestAvailable();
      return canVisual || canAudio;
    }
    return visualConfigured || this.isExplicitVideoDigestAvailable();
  }

  /** 当前是否具备可运行的伴看剧情摘要槽位（优先 cinema_digest，缺省回落 digest；支持纯台词，不强依赖 media 仓） */
  canRunCinemaDigest(): boolean {
    const cinemaModel = this.deps.cinemaDigestModel ?? this.deps.digestModel;
    if (!cinemaModel) return false;
    return Boolean(
      this.deps.forceCinemaDigestModel ||
        this.deps.forceDigestModel ||
        isCinemaDigestSlotConfigured(this.deps.getConfig()),
    );
  }

  scheduleAttachmentDigest(opts: {
    eventId: string;
    attachments?: string[];
    videoClip?: VideoClipDigestInput;
    voiceClip?: VoiceClipDigestInput;
    userText?: string;
    force?: boolean;
  }): Promise<string | null> | null {
    const digestModel = this.deps.digestModel;
    const audioDigestClient = this.deps.mediaDigestClient
      ? {
          canSummarize: () => this.deps.mediaDigestClient!.canSummarizeModality("audio", "background"),
          summarizeAudio: (req: Parameters<AudioDigestClient["summarizeAudio"]>[0]) =>
            this.deps.mediaDigestClient!.summarizeAudio(req, "background"),
        }
      : this.deps.audioDigestClient;
    const media = this.deps.media;
    if (!media) return null;
    const explicitDigestCaps = this.getExplicitDigestCapabilities();
    const visualConfigured = Boolean(
      digestModel &&
        (this.deps.forceDigestModel ||
          (isDigestSlotConfigured(this.deps.getConfig()) &&
            (!explicitDigestCaps || explicitDigestCaps.image.status !== "unsupported"))),
    );
    const hasImages =
      (Array.isArray(opts.attachments) && opts.attachments.length > 0) ||
      Boolean(opts.videoClip && opts.videoClip.frameHashes.length > 0);
    const hasNativeVideo = Boolean(opts.videoClip?.mediaHash);
    const hasAudio = Boolean(opts.voiceClip?.mediaHash);
    const canVisual = hasImages && visualConfigured;
    const canNativeVideo = hasNativeVideo && this.isExplicitVideoDigestAvailable();
    const canAudio = hasAudio && this.isExplicitAudioDigestAvailable();
    if (!canVisual && !canNativeVideo && !canAudio) return null;
    if (this.digestInFlight.has(opts.eventId)) {
      return this.attachmentDigestJobs.get(opts.eventId) ?? null;
    }

    this.digestInFlight.add(opts.eventId);
    const job = digestEventAttachments({
      eventId: opts.eventId,
      events: this.deps.events,
      digestModel: canVisual ? digestModel : undefined,
      audioDigestClient: canAudio ? audioDigestClient : undefined,
      videoDigestClient: canNativeVideo
        ? {
            summarizeVideo: (req) => this.deps.mediaDigestClient!.summarizeVideo(req, "background"),
          }
        : undefined,
      media,
      attachments: canVisual ? opts.attachments : undefined,
      videoClip: canVisual || canNativeVideo ? opts.videoClip : undefined,
      voiceClip: canAudio ? opts.voiceClip : undefined,
      userText: opts.userText,
      timeoutMs: this.deps.digestTimeoutMs,
      force: opts.force,
      onStateChanged: (ev) => this.deps.onAttachmentDigestUpdated?.(ev),
    }).finally(() => {
      this.digestInFlight.delete(opts.eventId);
      this.attachmentDigestJobs.delete(opts.eventId);
      this.pendingDigests.delete(job);
    });
    this.attachmentDigestJobs.set(opts.eventId, job);
    this.pendingDigests.add(job);
    return job;
  }

  /**
   * 并行触发当轮伴看剧情摘要（不阻塞主对话首字；与 scheduleAttachmentDigest 共用去重与停机等待集合）：
   * - 仅当配置了 llm.slots.digest（或测试 forceDigestModel）且本轮包含新画面或新台词/接力时运行；
   * - 跳过纯复用旧图无新台词的闲聊轮次；结果回填 events.metadata.cinemaDigest 供后续历史回放与睡前整理使用。
   */
  scheduleCinemaDigest(opts: {
    eventId: string;
    snapshot: CinemaDigestSnapshotInput;
    userText?: string;
    force?: boolean;
  }): Promise<string | null> | null {
    const cinemaModel = this.deps.cinemaDigestModel ?? this.deps.digestModel;
    if (!cinemaModel) return null;
    if (
      !this.deps.forceCinemaDigestModel &&
      !this.deps.forceDigestModel &&
      !isCinemaDigestSlotConfigured(this.deps.getConfig())
    ) {
      return null;
    }
    if (!shouldDigestCinemaSnapshot(opts.snapshot)) return null;
    const dedupeKey = `cinema:${opts.eventId}`;
    if (this.digestInFlight.has(dedupeKey)) return null;

    this.digestInFlight.add(dedupeKey);
    const job = digestCinemaTurnEvent({
      eventId: opts.eventId,
      events: this.deps.events,
      db: this.deps.db,
      digestModel: cinemaModel,
      media: this.deps.media,
      snapshot: opts.snapshot,
      userText: opts.userText,
      timeoutMs: this.deps.digestTimeoutMs ?? DEFAULT_CINEMA_DIGEST_TIMEOUT_MS,
      force: opts.force,
      onStateChanged: (ev) => this.deps.onCinemaDigestUpdated?.(ev),
      onScheduleRunningSynopsis: (refreshJob) => {
        this.pendingDigests.add(refreshJob);
        void refreshJob.finally(() => {
          this.pendingDigests.delete(refreshJob);
        });
      },
    }).finally(() => {
      this.digestInFlight.delete(dedupeKey);
      this.pendingDigests.delete(job);
    });
    this.pendingDigests.add(job);
    return job;
  }

  /** 等待当前所有在途并行附件摘要完成（供优雅停机与测试使用） */
  async waitForPendingDigests(): Promise<void> {
    while (this.pendingDigests.size > 0) {
      await Promise.allSettled(Array.from(this.pendingDigests));
    }
  }

  /**
   * 串行执行一轮对话或主动唤醒（ChatTurnLock 保护）。
   */
  runTurn(opts: {
    mode: "chat" | "wake";
    userText?: string;
    userEventId?: string;
    stickerId?: string;
    attachments?: string[];
    videoClip?: VideoClipDigestInput;
    voiceClip?: VoiceClipDigestInput;
    urgent?: boolean;
    wakeReason?: string;
    activityHint?: string;
    turnId?: string;
    groupId?: string;
    version?: number;
    historyBeforeSeq?: number;
    resumeCheckpoint?: TurnCheckpoint;
    signal?: AbortSignal;
    callbacks?: TurnStreamCallbacks;
  }): Promise<RunTurnResult> {
    const queuedUserId =
      opts.mode === "chat" &&
      opts.userEventId &&
      !opts.groupId &&
      opts.historyBeforeSeq === undefined
        ? opts.userEventId
        : null;
    if (opts.mode === "chat") {
      this.activeChatWaiters += 1;
      if (queuedUserId) {
        this.queuedUserEventIds.add(queuedUserId);
      }
      if (this.yieldableTidyAbort && !this.yieldableTidyAbort.signal.aborted) {
        this.yieldableTidyAbort.abort();
      }
    }
    return this.turnMutex
      .runExclusive(() => this.executeTurn(opts))
      .finally(() => {
        if (queuedUserId) {
          this.queuedUserEventIds.delete(queuedUserId);
        }
        if (opts.mode === "chat") {
          this.activeChatWaiters = Math.max(0, this.activeChatWaiters - 1);
        }
      });
  }

  private async executeTurn(opts: {
    mode: "chat" | "wake";
    userText?: string;
    userEventId?: string;
    stickerId?: string;
    attachments?: string[];
    videoClip?: VideoClipDigestInput;
    voiceClip?: VoiceClipDigestInput;
    urgent?: boolean;
    wakeReason?: string;
    activityHint?: string;
    turnId?: string;
    groupId?: string;
    version?: number;
    historyBeforeSeq?: number;
    resumeCheckpoint?: TurnCheckpoint;
    signal?: AbortSignal;
    callbacks?: TurnStreamCallbacks;
  }): Promise<RunTurnResult> {
    const turnId = opts.turnId ?? ulid(this.deps.clock.now());

    // 停机或上游已取消时直接短路返回，避免在 DB 即将关闭前仍触发查库或拼接提示词
    if (opts.signal?.aborted) {
      return {
        turnId,
        sessionId: this.activeState.sessionId,
        message: null,
        text: "",
        thinking: "",
        recallCount: 0,
        aborted: true,
        silent: false,
        rolledOver: false,
        touchedMemoryPaths: [],
      };
    }

    // 已取得 turnMutex 进入本轮执行：从“等待中排队集合”移出；若排队期间对应用户消息已被软删或弃用，直接短路退出避免生成孤立回复
    let checkpointInvalidatedByNewerConversation = false;
    if (opts.userEventId) {
      this.queuedUserEventIds.delete(opts.userEventId);
      const storedUser = this.deps.events.getById(opts.userEventId);
      if (!storedUser || storedUser.status !== "active") {
        return {
          turnId,
          sessionId: this.activeState.sessionId,
          message: null,
          text: "",
          thinking: "",
          recallCount: 0,
          aborted: true,
          silent: false,
          rolledOver: false,
          touchedMemoryPaths: [],
        };
      }
      // 在顺延 seq 之前复核：若排队等待锁期间已插入新对话/唤醒轮，旧检查点不再包含最新历史，必须失效重算
      if (opts.resumeCheckpoint && this.deps.events.hasActiveConversationEventAfter(storedUser.seq)) {
        checkpointInvalidatedByNewerConversation = true;
      }
      // 若该用户消息是在上一轮同步换段或唤醒/忙碌轮期间排队落盘的，重绑到新 sessionId 并将 seq 顺延至最新尾部（绝不排在旧回复之前）
      if (!opts.groupId) {
        if (storedUser.sessionId !== this.activeState.sessionId) {
          this.deps.events.rebindEventSessionId(storedUser.id, this.activeState.sessionId);
        }
        if (opts.mode === "chat" && opts.historyBeforeSeq === undefined) {
          const reordered = this.deps.events.moveEventToTail(opts.userEventId);
          if (reordered.moved && reordered.event) {
            opts.callbacks?.onUserMessageReordered?.(reordered.event);
          }
        }
      }
    }

    // 若携带图片、短视频抽帧或系统音频/无文字语音，立即起跑轻量 digest 摘要（附言先脱敏再发往摘要模型）
    if (
      opts.userEventId &&
      ((opts.attachments && opts.attachments.length > 0) ||
        opts.videoClip ||
        (opts.voiceClip && (opts.voiceClip.source === "system_audio" || !opts.userText?.trim())))
    ) {
      void this.scheduleAttachmentDigest({
        eventId: opts.userEventId,
        attachments: opts.attachments,
        videoClip: opts.videoClip,
        voiceClip: opts.voiceClip,
        userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
      });
    }

    let turnSessionId = this.activeState.sessionId;
    const cp =
      !checkpointInvalidatedByNewerConversation &&
      opts.resumeCheckpoint &&
      opts.resumeCheckpoint.sessionId === turnSessionId
        ? opts.resumeCheckpoint
        : undefined;
    const tier1Tools = this.deps.registry.getTier1Definitions();

    let systemPrompt: string;
    let messages: ChatMessage[];
    let dynamicUserContent: ChatUserContent | null = null;
    let initialHistoryCount = 0;
    let injectedDoorNoteMaxId: string | null;
    let injectedNoticeMaxId: string | null = null;
    let injectedDeskMaxUpdatedAt: number | null = null;
    let injectedHubMaxUpdatedAt: number | null = null;
    let injectedDrawerTitlesMaxUpdatedAt: number | null = null;
    let injectedHousePresenceMaxUpdatedAt: number | null = null;
    let pendingBaselineSnapshot: SessionBaselineSnapshot | null = null;
    let consumedPrefixDeltaEntries: Array<[string, string]> = [];
    let pendingAnnouncedStateLongTerm: { set: true; value: string | null } | null = null;
    let pendingTurnEnvelope: TurnEnvelope | null = null;
    let pendingLessonPins: Array<{
      path: string;
      title: string;
      body: string;
      updatedAt: number;
    }> = [];
    let deliveredDueKeys: string[] = [];
    let recallCount: number;
    let wakeCinemaSnapshot: Record<string, unknown> | undefined = cp?.wakeCinemaSnapshot;
    let wakeTimeHint: string | null = cp?.wakeTimeHint ?? null;
    let wakeTurnEnvelope: TurnEnvelope | null = cp?.wakeTurnEnvelope ?? null;
    let wakeSilentEnvelope: TurnEnvelope | null = cp?.wakeSilentEnvelope ?? null;

    const identity = await readIdentityProfile(
      this.deps.dataDir,
      this.deps.clock.now(),
      this.deps.clock.timeZone,
    );
    const userLabel = identity.userName ?? identity.userPronoun ?? "TA";

    const userPromptForTurn = this.deps.getConfig().userPrompt ?? "";
    let recordedSentUserPrompt = Boolean(cp);
    const markUserPromptSentOnce = () => {
      if (recordedSentUserPrompt) return;
      recordedSentUserPrompt = true;
      this.deps.events.recordSentUserPrompt(userPromptForTurn, this.deps.clock.now());
    };

    const isReroll = Boolean(opts.groupId || opts.historyBeforeSeq !== undefined);
    if (cp) {
      systemPrompt = cp.systemPrompt;
      messages = [...cp.messages];
      initialHistoryCount = Math.max(0, messages.length - 1);
      injectedDoorNoteMaxId = cp.injectedDoorNoteMaxId;
      injectedNoticeMaxId = cp.injectedNoticeMaxId;
      injectedDeskMaxUpdatedAt = cp.injectedDeskMaxUpdatedAt ?? null;
      injectedHubMaxUpdatedAt = cp.injectedHubMaxUpdatedAt ?? null;
      injectedDrawerTitlesMaxUpdatedAt = cp.injectedDrawerTitlesMaxUpdatedAt ?? null;
      injectedHousePresenceMaxUpdatedAt = cp.injectedHousePresenceMaxUpdatedAt ?? null;
      pendingBaselineSnapshot = cp.pendingBaselineSnapshot ?? null;
      consumedPrefixDeltaEntries = cp.consumedPrefixDeltaEntries ?? [];
      pendingAnnouncedStateLongTerm = cp.pendingAnnouncedStateLongTerm ?? null;
      pendingTurnEnvelope = cp.pendingTurnEnvelope ?? null;
      pendingLessonPins = cp.pendingLessonPins ? [...cp.pendingLessonPins] : [];
      recallCount = cp.recallCount;
      if (cp.recallCount > 0 && this.deps.db && cp.turnId !== turnId) {
        cloneTurnRecallTraces(this.deps.db, cp.turnId, turnId, this.deps.clock.now());
      }
    } else {
      await this.ensureContinuityFrozen();
      systemPrompt = await this.getOrBuildStaticPrefix();
      const history = this.buildHistoryMessages(
        userLabel,
        opts.userEventId,
        opts.historyBeforeSeq,
      );
      initialHistoryCount = history.length;
      const recentTurns = history
        .filter(
          (m): m is { role: "user" | "assistant"; content: string; timestamp: number } =>
            (m.role === "user" || m.role === "assistant") &&
            typeof m.content === "string" &&
            m.content.trim().length > 0,
        )
        .map((m) => ({
          role: m.role,
          content: m.role === "user" ? stripTurnEnvelopeForRecall(m.content) : m.content,
        }))
        .filter((m) => m.content.trim().length > 0)
        .slice(-(this.deps.getConfig().recall?.queryWindowTurns ?? 4));
      const storedUserForActivity =
        opts.mode === "chat" && opts.userEventId
          ? this.deps.events.getById(opts.userEventId)
          : null;
      const rawExistingSnapshot = storedUserForActivity?.metadata?.cinemaSnapshot;
      const existingCinemaSnapshot =
        rawExistingSnapshot &&
        typeof rawExistingSnapshot === "object" &&
        !Array.isArray(rawExistingSnapshot)
          ? (rawExistingSnapshot as object)
          : undefined;
      const rawUserShare = storedUserForActivity?.metadata?.userShare;
      const existingUserShare =
        rawUserShare &&
        typeof rawUserShare === "object" &&
        !Array.isArray(rawUserShare) &&
        typeof (rawUserShare as { content?: unknown }).content === "string"
          ? {
              title:
                typeof (rawUserShare as { title?: unknown }).title === "string"
                  ? (rawUserShare as { title: string }).title
                  : "未命名便签",
              content: (rawUserShare as { content: string }).content,
              ...(Array.isArray((rawUserShare as { images?: unknown }).images)
                ? {
                    images: ((rawUserShare as { images: unknown[] }).images).filter(
                      (x): x is string => typeof x === "string" && x.trim().length > 0,
                    ),
                  }
                : {}),
            }
          : undefined;
      const existingEnvelopePrefix = storedUserForActivity
        ? this.getEventEnvelopePrefix(storedUserForActivity)
        : "";
      let turnEnvelopeText: string | null = existingEnvelopePrefix || null;
      if (opts.mode === "chat") {
        if (!turnEnvelopeText && !isReroll) {
          const nowMsForTurn = storedUserForActivity?.createdAt ?? this.deps.clock.now();
          const delta = await this.collectTurnDeltaItems({
            nowMs: nowMsForTurn,
            tz: this.deps.clock.timeZone,
            userLabel,
          });
          injectedNoticeMaxId = delta.injectedNoticeMaxId;
          injectedDeskMaxUpdatedAt = delta.injectedDeskMaxUpdatedAt;
          injectedHubMaxUpdatedAt = delta.injectedHubMaxUpdatedAt;
          injectedDrawerTitlesMaxUpdatedAt = delta.injectedDrawerTitlesMaxUpdatedAt;
          injectedHousePresenceMaxUpdatedAt = delta.injectedHousePresenceMaxUpdatedAt;
          pendingBaselineSnapshot = delta.pendingBaselineSnapshot;
          consumedPrefixDeltaEntries = delta.consumedPrefixDeltaEntries;
          pendingAnnouncedStateLongTerm = delta.pendingAnnouncedStateLongTerm;
          const prevInteractionMs = this.deps.events.getPreviousSessionInteractionMs(
            this.activeState.sessionId,
            {
              excludeEventId: opts.userEventId,
              excludeEventIds: this.queuedUserEventIds,
              beforeSeq: storedUserForActivity?.seq ?? opts.historyBeforeSeq,
            },
          );
          const envelope = buildTurnEnvelope({
            prevInteractionMs,
            nowMs: nowMsForTurn,
            timeZone: this.deps.clock.timeZone,
            items: delta.items,
          });
          if (envelope) {
            turnEnvelopeText = envelope.rendered;
            // 推迟到非静默轮次成功落盘后再写回 metadata.turnEnvelope，避免失败重试跳过游标推进或重复固化
            if (opts.userEventId) {
              pendingTurnEnvelope = envelope;
            }
          }
        }
      } else if (opts.mode === "wake") {
        const nowMsForTurn = this.deps.clock.now();
        const delta = await this.collectTurnDeltaItems({
          nowMs: nowMsForTurn,
          tz: this.deps.clock.timeZone,
          userLabel,
        });
        injectedNoticeMaxId = delta.injectedNoticeMaxId;
        injectedDeskMaxUpdatedAt = delta.injectedDeskMaxUpdatedAt;
        injectedHubMaxUpdatedAt = delta.injectedHubMaxUpdatedAt;
        injectedDrawerTitlesMaxUpdatedAt = delta.injectedDrawerTitlesMaxUpdatedAt;
        injectedHousePresenceMaxUpdatedAt = delta.injectedHousePresenceMaxUpdatedAt;
        pendingBaselineSnapshot = delta.pendingBaselineSnapshot;
        consumedPrefixDeltaEntries = delta.consumedPrefixDeltaEntries;
        pendingAnnouncedStateLongTerm = delta.pendingAnnouncedStateLongTerm;
        const prevNonSilentMs = this.deps.events.getPreviousSessionInteractionMs(
          this.activeState.sessionId,
          {
            excludeEventIds: this.queuedUserEventIds,
            beforeSeq: opts.historyBeforeSeq,
          },
        );
        const prevAnyMs = this.deps.events.getPreviousSessionInteractionMs(
          this.activeState.sessionId,
          {
            excludeEventIds: this.queuedUserEventIds,
            beforeSeq: opts.historyBeforeSeq,
            includeSilentWake: true,
          },
        );
        const prevInteractionMs =
          prevNonSilentMs !== null && prevAnyMs !== null
            ? Math.max(prevNonSilentMs, prevAnyMs)
            : (prevNonSilentMs ?? prevAnyMs);
        const envelope = buildTurnEnvelope({
          prevInteractionMs,
          nowMs: nowMsForTurn,
          timeZone: this.deps.clock.timeZone,
          items: delta.items,
        });
        wakeTurnEnvelope = envelope;
        wakeSilentEnvelope = buildTurnEnvelope({
          prevInteractionMs,
          nowMs: nowMsForTurn,
          timeZone: this.deps.clock.timeZone,
          items: [],
        });
        turnEnvelopeText = envelope?.rendered ?? null;
      }
      const dynamic = await this.buildDynamicUserMessage({
        mode: opts.mode,
        turnId,
        userEventId: opts.userEventId,
        userText: opts.userText ?? "",
        userLabel,
        ...(turnEnvelopeText ? { turnEnvelope: turnEnvelopeText } : {}),
        recentTurns,
        stickerId: opts.stickerId,
        attachments: opts.attachments,
        videoClip: opts.videoClip,
        voiceClip: opts.voiceClip,
        ...(existingUserShare ? { userShare: existingUserShare } : {}),
        urgent: opts.urgent,
        wakeReason: opts.wakeReason,
        activityHint: opts.activityHint,
        ...(existingCinemaSnapshot ? { replayActivitySnapshot: existingCinemaSnapshot } : {}),
        ...(isReroll && !existingCinemaSnapshot ? { skipLiveActivityFetch: true } : {}),
        signal: opts.signal,
      });
      if (
        opts.mode === "chat" &&
        !isReroll &&
        !existingCinemaSnapshot &&
        opts.userEventId &&
        dynamic.activitySnapshot
      ) {
        const digestSnapshot = dynamic.activitySnapshot as CinemaDigestSnapshotInput;
        const { verifiedCharacters: _omitForPersist, ...persistedSnapshot } =
          dynamic.activitySnapshot as Record<string, unknown>;
        const updatedUserEv = this.deps.events.setCinemaSnapshot(
          opts.userEventId,
          persistedSnapshot,
        );
        if (updatedUserEv) {
          this.deps.onCinemaSnapshotUpdated?.(updatedUserEv);
        }
        // 与主模型并行生成当轮伴看剧情摘要（仅含新图或新台词时触发，绝不阻塞主对话）
        void this.scheduleCinemaDigest({
          eventId: opts.userEventId,
          snapshot: digestSnapshot,
          userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
        });
      } else if (
        opts.mode === "wake" &&
        dynamic.activitySnapshot &&
        formatCoarseWakePhrase(opts.wakeReason) === "一起看视频时醒的"
      ) {
        const { verifiedCharacters: _omitForPersist, ...persistedSnapshot } =
          dynamic.activitySnapshot as Record<string, unknown>;
        wakeCinemaSnapshot = persistedSnapshot;
      }
      dynamicUserContent = dynamic.content;
      injectedDoorNoteMaxId = dynamic.injectedDoorNoteMaxId;
      deliveredDueKeys = dynamic.deliveredDueKeys;
      recallCount = dynamic.recallCount;
      pendingLessonPins = dynamic.lessonPins.map((p) => ({
        path: p.path,
        title: p.title,
        body: p.body,
        updatedAt: p.updatedAt,
      }));
      messages = [
        ...history,
        { role: "user", content: dynamic.content, timestamp: this.deps.clock.now() },
      ];
    }

    const toolCtx: ToolExecutionContext = {
      turnId,
      sessionId: turnSessionId,
      mode: opts.mode,
      touchedMemoryPaths: new Set<string>(cp?.touchedMemoryPaths ?? []),
      // 仅统计 express 工具调用次数（排除内联贴纸与图片），避免断点续跑错误扣减 express 额度
      expressionCount: cp ? cp.expressions.filter((e) => !e.sticker && !e.image).length : 0,
      expressions: cp ? [...cp.expressions] : [],
      shares: cp ? [...cp.shares] : [],
      deskCards: cp?.deskCards ? cp.deskCards.map((c) => ({ ...c })) : [],
      musicHandovers: cp?.musicHandovers ? cp.musicHandovers.map((c) => ({ ...c })) : [],
      drawerRequests: cp?.drawerRequests ? cp.drawerRequests.map((c) => ({ ...c })) : [],
      scheduleCards: cp?.scheduleCards
        ? cp.scheduleCards.map((c) => ({
            ...c,
            ...(c.summaryLines ? { summaryLines: [...c.summaryLines] } : {}),
          }))
        : [],
      cinemaProposals: cp?.cinemaProposals ? cp.cinemaProposals.map((c) => ({ ...c })) : [],
      watchInvites: cp?.watchInvites
        ? cp.watchInvites.map((c) => ({
            ...c,
            ...(c.watchSource ? { watchSource: { ...c.watchSource } } : {}),
          }))
        : [],
      pendingDoorUpdates: cp?.pendingDoorUpdates ? cp.pendingDoorUpdates.map((u) => ({ ...u })) : [],
      pendingSystemNotices: cp?.pendingSystemNotices
        ? cp.pendingSystemNotices.map((n) => ({
            ...n,
            ...(n.metadata ? { metadata: { ...n.metadata } } : {}),
          }))
        : [],
      pendingDoorNotes: cp?.pendingDoorNotes ? cp.pendingDoorNotes.map((n) => ({ ...n })) : [],
      signal: opts.signal,
      onExpression: (p) => opts.callbacks?.onExpression?.(p),
      onDeskCard: (card) => opts.callbacks?.onDeskCard?.(card),
      onMusicHandoverCard: (card) => opts.callbacks?.onMusicHandoverCard?.(card),
      onDrawerRequestCard: (card) => opts.callbacks?.onDrawerRequestCard?.(card),
      onScheduleCard: (card) => opts.callbacks?.onScheduleCard?.(card),
      onCinemaProposalCard: (card) => opts.callbacks?.onCinemaProposalCard?.(card),
      onWatchInviteCard: (card) => opts.callbacks?.onWatchInviteCard?.(card),
      onDeskUpdated: (info) => opts.callbacks?.onDeskUpdated?.(info),
      onDrawerUpdated: (info) => opts.callbacks?.onDrawerUpdated?.(info),
      onDrawerRequestUpdated: (req) => opts.callbacks?.onDrawerRequestUpdated?.(req),
      onDoorUpdated: (s, n) => opts.callbacks?.onDoorUpdated?.(s, n),
      onResidentStatusUpdated: (st) => opts.callbacks?.onResidentStatusUpdated?.(st),
      onAvatarsUpdated: (av) => opts.callbacks?.onAvatarsUpdated?.(av),
      onDoorNotePersisted: (ev) => opts.callbacks?.onDoorNotePersisted?.(ev),
      onMessageRetracted: (ev) => opts.callbacks?.onMessageRetracted?.(ev),
      requestApproval: opts.callbacks?.onRequestApproval,
      requestUserInput: opts.callbacks?.onRequestUserInput,
    };

    // 流式正文 `[sticker:id]` / `[image:media:<hash>]` 轻标签解析状态（支持跨 chunk 缓冲、跳过代码块、有序混排落盘）
    const stickerParser = new StickerTagStreamParser();
    const asideFilter = new AsideStreamFilter();
    let turnAside: string | null = cp?.aside ?? null;
    let sawAnyAsideTag = cp?.sawAnyAsideTag ?? false;
    const turnBlocks: MessageBlock[] = cp?.blocks
      ? cp.blocks.map((b) => ({ ...b }))
      : cp?.fullText
        ? [{ type: "text", text: cp.fullText }]
        : [];
    let currentStepBlocks: MessageBlock[] = [];
    let lastStepBlocks: MessageBlock[] = [];
    let inlineStickerCount = toolCtx.expressions.filter((e) => Boolean(e.sticker)).length;
    let inlineImageCount = toolCtx.expressions.filter((e) => Boolean(e.image)).length;
    let sawAnyStickerTag = cp?.sawAnyStickerTag ?? false;
    let visibleFullText = cp?.fullText ?? "";
    let rawFullText = cp?.blocks ? renderBlocksForHistory(cp.blocks) : (cp?.fullText ?? "");

    const appendTextBlockTo = (target: MessageBlock[], text: string) => {
      if (!text) return;
      const last = target[target.length - 1];
      if (last && last.type === "text") {
        last.text += text;
      } else {
        target.push({ type: "text", text });
      }
    };

    const emitParsedPieces = (pieces: StickerStreamPiece[], forwardToCallbacks: boolean) => {
      for (const piece of pieces) {
        if (piece.type === "text") {
          if (!piece.text) continue;
          visibleFullText += piece.text;
          appendTextBlockTo(turnBlocks, piece.text);
          appendTextBlockTo(currentStepBlocks, piece.text);
          if (forwardToCallbacks) {
            opts.callbacks?.onTextDelta?.(piece.text);
          }
          continue;
        }
        if (piece.type === "image_tag") {
          sawAnyStickerTag = true;
          if (inlineImageCount >= MAX_INLINE_IMAGES_PER_TURN) {
            continue;
          }
          const mediaRec = this.deps.media?.get(piece.hash);
          if (!mediaRec || mediaRec.expired || !mediaRec.mimeType.startsWith("image/")) {
            // 未命中有效图片媒体时静默剥离，绝不向用户气泡泄漏 `[image:media:...]`
            continue;
          }
          inlineImageCount += 1;
          const image = {
            hash: mediaRec.hash,
            url: `/api/v1/media/${mediaRec.hash}`,
          };
          turnBlocks.push({ type: "image", ...image });
          currentStepBlocks.push({ type: "image", ...image });
          const payload: ExpressionPayload = { image };
          toolCtx.expressions.push(payload);
          if (forwardToCallbacks) {
            opts.callbacks?.onExpression?.(payload);
          }
          continue;
        }
        sawAnyStickerTag = true;
        if (inlineStickerCount >= MAX_STICKERS_PER_TURN) {
          continue;
        }
        const stickerRec = this.deps.events.getSticker(piece.id);
        if (!stickerRec) {
          // 轻标签未命中贴纸库时静默剥离，绝不向用户气泡泄漏 `[sticker:xxx]`
          continue;
        }
        inlineStickerCount += 1;
        this.deps.events.incrementStickerUsage(stickerRec.id, "resident");
        const sticker = {
          id: stickerRec.id,
          label: stickerRec.label,
          url: `/api/v1/media/${stickerRec.mediaHash}`,
        };
        turnBlocks.push({ type: "sticker", ...sticker });
        currentStepBlocks.push({ type: "sticker", ...sticker });
        const payload: ExpressionPayload = { sticker };
        toolCtx.expressions.push(payload);
        if (forwardToCallbacks) {
          opts.callbacks?.onExpression?.(payload);
        }
      }
    };

    const pushVisibleChunk = (rawDelta: string, forwardToCallbacks: boolean) => {
      const vis = asideFilter.push(rawDelta);
      if (vis) {
        emitParsedPieces(stickerParser.push(vis), forwardToCallbacks);
      }
    };

    const flushAsideAndStickers = (forwardToCallbacks: boolean) => {
      const asideTail = asideFilter.flush();
      if (asideTail.visible) {
        emitParsedPieces(stickerParser.push(asideTail.visible), forwardToCallbacks);
      }
      if (asideTail.sawAsideTag) {
        sawAnyAsideTag = true;
        const nextPart = (asideTail.aside ?? "").trim();
        if (nextPart.length > 0) {
          turnAside =
            turnAside && turnAside.trim().length > 0 ? `${turnAside.trim()}\n${nextPart}` : nextPart;
        } else if (turnAside === null) {
          turnAside = "";
        }
      }
      emitParsedPieces(stickerParser.flush(), forwardToCallbacks);
    };

    const retryDelays = this.deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    const recordedToolCalls: Array<{
      id: string;
      name: string;
      arguments: Record<string, unknown>;
      ok: boolean;
      output: string;
    }> = cp ? [...cp.recordedToolCalls] : [];
    const toolSummary: JournalStepTool[] = cp ? [...cp.toolSummary] : [];
    const toolProgress: ToolProgressEvent[] = cp ? cp.toolProgress.map((tp) => ({ ...tp, turnId })) : [];
    const liveToolProgress: ToolProgressEvent[] = toolProgress.map((tp) => ({ ...tp }));
    const upsertLiveToolProgress = (entry: ToolProgressEvent) => {
      const idx = liveToolProgress.findIndex((t) => t.callId === entry.callId);
      if (idx >= 0) {
        liveToolProgress[idx] = { ...entry };
      } else {
        liveToolProgress.push({ ...entry });
      }
    };
    const journalSteps: JournalStepRecord[] = cp?.journalSteps
      ? cp.journalSteps.map((s) => ({
          step: s.step,
          ...(s.thinking ? { thinking: s.thinking } : {}),
          tools: [...s.tools],
        }))
      : [];
    const pendingToolSteps: PendingToolStepRecord[] = cp?.pendingToolSteps
      ? cp.pendingToolSteps.map((s) => ({
          step: s.step,
          content: s.content,
          thinking: s.thinking,
          ...(s.model ? { model: s.model } : {}),
          ...(s.provider ? { provider: s.provider } : {}),
          toolCalls: s.toolCalls.map((tc) => ({ ...tc, arguments: { ...tc.arguments } })),
          toolResults: s.toolResults.map((tr) => ({ ...tr, arguments: { ...tr.arguments } })),
        }))
      : [];
    const ensureJournalStep = (stepNum: number): JournalStepRecord => {
      let existing = journalSteps.find((s) => s.step === stepNum);
      if (!existing) {
        existing = { step: stepNum, tools: [] };
        journalSteps.push(existing);
      }
      return existing;
    };

    let fullThinking = cp?.fullThinking ?? "";
    const buildLiveActiveTurnSnapshot = (): ActiveTurnSnapshot => {
      const stepMap = new Map<number, ActiveTurnJournalStepSnapshot>();
      for (const js of journalSteps) {
        stepMap.set(js.step, {
          step: js.step,
          ...(js.thinking ? { thinking: redactSecrets(js.thinking).text } : {}),
          tools: [],
        });
      }
      for (const tp of liveToolProgress) {
        if (tp.kind === "screen" || tp.kind === "audio") continue;
        const stepNum = tp.step ?? 0;
        let entry = stepMap.get(stepNum);
        if (!entry) {
          entry = { step: stepNum, tools: [] };
          stepMap.set(stepNum, entry);
        }
        entry.tools.push({ ...tp });
      }
      const orderedSteps = Array.from(stepMap.values())
        .sort((a, b) => a.step - b.step)
        .filter((s) => (s.thinking && s.thinking.length > 0) || s.tools.length > 0);
      return {
        turnId,
        mode: opts.mode,
        thinking: redactSecrets(fullThinking).text,
        text: redactSecrets(visibleFullText).text,
        blocks: turnBlocks.map((b) =>
          b.type === "text" ? { type: "text" as const, text: redactSecrets(b.text).text } : { ...b },
        ),
        expressions: toolCtx.expressions.map((e) => ({ ...e })),
        tools: liveToolProgress.map((t) => ({ ...t })),
        journalSteps: orderedSteps,
      };
    };

    // wake 模式在前 16 字符确认非 [SILENT]（或产生实质工具调用）前暂缓广播
    let streamStarted = opts.mode !== "wake" || Boolean(cp);
    const pendingThinkingChunks: Array<{ delta: string; step: number }> = [];
    let pendingText = "";
    const flushWakeStart = (flushOpts?: { flushStepBuffers?: boolean }) => {
      if (streamStarted) return;
      streamStarted = true;
      this.activeTurn = { turnId, mode: opts.mode };
      this.activeTurnSnapshotProvider = buildLiveActiveTurnSnapshot;
      opts.callbacks?.onTurnStart?.({ turnId, mode: opts.mode });
      for (const item of pendingThinkingChunks) {
        opts.callbacks?.onThinkingDelta?.(item.delta, item.step);
      }
      pendingThinkingChunks.length = 0;
      if (pendingText) {
        const toProcess = pendingText;
        pendingText = "";
        pushVisibleChunk(toProcess, true);
      }
      if (flushOpts?.flushStepBuffers) {
        flushAsideAndStickers(true);
        asideFilter.reset();
        stickerParser.reset();
      }
    };

    if (streamStarted) {
      this.activeTurn = { turnId, mode: opts.mode };
      this.activeTurnSnapshotProvider = buildLiveActiveTurnSnapshot;
      opts.callbacks?.onTurnStart?.({ turnId, mode: opts.mode });
      if (cp) {
        // 断点续跑：先向客户端补推前序已完成步骤的思考链、工具手账进度与前缀正文
        if (cp.journalSteps && cp.journalSteps.length > 0) {
          for (const js of cp.journalSteps) {
            if (js.thinking) {
              opts.callbacks?.onThinkingDelta?.(js.thinking, js.step);
            }
          }
        } else if (cp.fullThinking) {
          opts.callbacks?.onThinkingDelta?.(cp.fullThinking, 0);
        }
        for (const tp of cp.toolProgress) {
          opts.callbacks?.onToolProgress?.({ ...tp, turnId });
        }
        // 回放前序非内联具身表达（震动/氛围/微动），再按 blocks 顺序补推文字、贴纸与图片，保证断点重试界面无丢失
        for (const expr of cp.expressions) {
          if (!expr.sticker && !expr.image) {
            opts.callbacks?.onExpression?.(expr);
          }
        }
        if (cp.blocks && cp.blocks.length > 0) {
          for (const b of cp.blocks) {
            if (b.type === "text") {
              if (b.text) opts.callbacks?.onTextDelta?.(b.text);
            } else if (b.type === "sticker") {
              opts.callbacks?.onExpression?.({
                sticker: { id: b.id, label: b.label, url: b.url },
              });
            } else if (b.type === "image") {
              opts.callbacks?.onExpression?.({
                image: { hash: b.hash, url: b.url },
              });
            }
          }
        } else if (cp.fullText) {
          opts.callbacks?.onTextDelta?.(cp.fullText);
        }
      }
    }

    const cfgForTurn = this.deps.getConfig();
    const effectiveThinkingLevel = resolveEffectiveThinkingLevel(cfgForTurn);
    const effectiveThinkingBudget = cfgForTurn.llm?.thinking?.budgetTokens;
    let activeModelId = this.deps.chatModel.modelId;
    let activeProviderId = this.deps.chatModel.providerId;
    let modelSwitchBroadcasted = false;
    const maybeBroadcastModelSwitch = (modelId: string | undefined, reason?: string) => {
      if (
        modelSwitchBroadcasted ||
        opts.mode !== "chat" ||
        !modelId ||
        !this.lastAssistantModel ||
        this.lastAssistantModel === modelId
      ) {
        return;
      }
      modelSwitchBroadcasted = true;
      opts.callbacks?.onModelSwitched?.({ turnId, model: modelId, reason });
    };
    maybeBroadcastModelSwitch(activeModelId);

    let lastStepText = "";
    let hadToolStepsInTurn = (cp?.completedToolSteps ?? 0) > 0;
    let committedText = visibleFullText;
    let committedBlocks: MessageBlock[] = turnBlocks.map((b) => ({ ...b }));
    let committedSawAnyStickerTag = sawAnyStickerTag;
    let committedAside: string | null = turnAside;
    let committedSawAnyAsideTag = sawAnyAsideTag;
    let committedThinking = fullThinking;
    let completedToolSteps = cp?.completedToolSteps ?? 0;
    let aborted = false;
    let truncated = false;
    let thresholdReached = cp?.rolledOver ?? false;
    let rolledOver = false;
    let overflowRecovered = false;
    let overflowCheckpointDisabled = false;
    let lastUsage: {
      model?: string;
      inputTokens: number;
      outputTokens: number;
      totalTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      estimatedCostUsd?: number;
    } | undefined;
    let lastError: { code: LlmErrorCode; message: string; retryable: boolean } | undefined;

    const sanitizeCheckpointMessage = (msg: ChatMessage): ChatMessage => {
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
    };

    const buildCheckpoint = (): TurnCheckpoint | undefined => {
      if (completedToolSteps <= 0 || overflowCheckpointDisabled) return undefined;
      return {
        turnId,
        sessionId: turnSessionId,
        mode: opts.mode,
        userEventId: opts.userEventId,
        systemPrompt,
        messages: messages.map(sanitizeCheckpointMessage),
        fullText: redactSecrets(committedText).text,
        fullThinking: redactSecrets(committedThinking).text,
        recordedToolCalls: recordedToolCalls.map((tc) => ({
          ...tc,
          arguments: redactUnknownJson(tc.arguments).value,
          output: redactSecrets(tc.output).text,
        })),
        toolSummary: [...toolSummary],
        toolProgress: [...toolProgress],
        journalSteps: journalSteps
          .filter((s) => s.step < completedToolSteps)
          .map((s) => ({
            step: s.step,
            ...(s.thinking ? { thinking: redactSecrets(s.thinking).text } : {}),
            tools: [...s.tools],
          })),
        pendingToolSteps: pendingToolSteps.map((s) => ({
          step: s.step,
          content: redactSecrets(s.content).text,
          thinking: s.thinking ? redactSecrets(s.thinking).text : null,
          ...(s.model ? { model: s.model } : {}),
          ...(s.provider ? { provider: s.provider } : {}),
          toolCalls: s.toolCalls.map((tc) => ({
            ...tc,
            arguments: redactUnknownJson(tc.arguments).value,
          })),
          toolResults: s.toolResults.map((tr) => ({
            ...tr,
            arguments: redactUnknownJson(tr.arguments).value,
            output: redactSecrets(tr.output).text,
          })),
        })),
        blocks: committedBlocks.map((b) =>
          b.type === "text" ? { type: "text" as const, text: redactSecrets(b.text).text } : { ...b },
        ),
        sawAnyStickerTag: committedSawAnyStickerTag,
        ...(committedAside !== null ? { aside: redactSecrets(committedAside).text } : {}),
        sawAnyAsideTag: committedSawAnyAsideTag,
        expressions: [...toolCtx.expressions],
        shares: (toolCtx.shares ?? []).map((sh) => ({
          ...sh,
          title: redactSecrets(sh.title).text,
          content: redactSecrets(sh.content).text,
        })),
        ...(toolCtx.deskCards && toolCtx.deskCards.length > 0
          ? { deskCards: toolCtx.deskCards.map((c) => ({ ...c })) }
          : {}),
        ...(toolCtx.musicHandovers && toolCtx.musicHandovers.length > 0
          ? { musicHandovers: toolCtx.musicHandovers.map((c) => ({ ...c })) }
          : {}),
        ...(toolCtx.drawerRequests && toolCtx.drawerRequests.length > 0
          ? { drawerRequests: toolCtx.drawerRequests.map((c) => ({ ...c })) }
          : {}),
        ...(toolCtx.scheduleCards && toolCtx.scheduleCards.length > 0
          ? {
              scheduleCards: toolCtx.scheduleCards.map((c) => ({
                ...c,
                ...(c.summaryLines ? { summaryLines: [...c.summaryLines] } : {}),
              })),
            }
          : {}),
        ...(toolCtx.cinemaProposals && toolCtx.cinemaProposals.length > 0
          ? { cinemaProposals: toolCtx.cinemaProposals.map((c) => ({ ...c })) }
          : {}),
        ...(toolCtx.watchInvites && toolCtx.watchInvites.length > 0
          ? {
              watchInvites: toolCtx.watchInvites.map((c) => ({
                ...c,
                ...(c.watchSource ? { watchSource: { ...c.watchSource } } : {}),
              })),
            }
          : {}),
        ...(toolCtx.pendingDoorUpdates && toolCtx.pendingDoorUpdates.length > 0
          ? { pendingDoorUpdates: toolCtx.pendingDoorUpdates.map((u) => ({ ...u })) }
          : {}),
        ...(toolCtx.pendingSystemNotices && toolCtx.pendingSystemNotices.length > 0
          ? {
              pendingSystemNotices: toolCtx.pendingSystemNotices.map((n) => ({
                ...n,
                ...(n.metadata ? { metadata: { ...n.metadata } } : {}),
              })),
            }
          : {}),
        ...(toolCtx.pendingDoorNotes && toolCtx.pendingDoorNotes.length > 0
          ? {
              pendingDoorNotes: toolCtx.pendingDoorNotes.map((n) => ({
                content: redactSecrets(n.content).text,
              })),
            }
          : {}),
        touchedMemoryPaths: Array.from(toolCtx.touchedMemoryPaths),
        injectedDoorNoteMaxId,
        injectedNoticeMaxId,
        injectedDeskMaxUpdatedAt,
        injectedHubMaxUpdatedAt,
        injectedDrawerTitlesMaxUpdatedAt,
        injectedHousePresenceMaxUpdatedAt,
        ...(pendingBaselineSnapshot ? { pendingBaselineSnapshot } : {}),
        ...(consumedPrefixDeltaEntries.length > 0 ? { consumedPrefixDeltaEntries } : {}),
        ...(pendingAnnouncedStateLongTerm ? { pendingAnnouncedStateLongTerm } : {}),
        ...(pendingTurnEnvelope ? { pendingTurnEnvelope } : {}),
        ...(pendingLessonPins.length > 0
          ? {
              pendingLessonPins: pendingLessonPins.map((p) => ({
                ...p,
                title: redactSecrets(p.title).text,
                body: redactSecrets(p.body).text,
              })),
            }
          : {}),
        recallCount,
        completedToolSteps,
        rolledOver: thresholdReached,
        ...(wakeCinemaSnapshot ? { wakeCinemaSnapshot } : {}),
        ...(wakeTimeHint ? { wakeTimeHint } : {}),
        ...(wakeTurnEnvelope ? { wakeTurnEnvelope } : {}),
        ...(wakeSilentEnvelope ? { wakeSilentEnvelope } : {}),
      };
    };

    try {
      for (let step = completedToolSteps; step <= MAX_TOOL_STEPS; step++) {
        if (opts.signal?.aborted) {
          aborted = true;
          break;
        }

        // 第 MAX_TOOL_STEPS 步为无工具兜底收尾步，确保连续工具调用达上限后仍能吐出最终正文
        const isWrapUpStep = step === MAX_TOOL_STEPS;
        let stepText = "";
        let stepThinking = "";
        currentStepBlocks = [];
        const stepThinkingAcc = new ThinkingBlockAccumulator();
        let stepStopReason: ChatStopReason | undefined;
        const stepToolCalls: ChatToolCall[] = [];
        let retryStepAfterOverflow = false;

        // 对齐 Spec 01 §1.3：429 / 5xx（RATE_LIMITED / PROVIDER_ERROR）在尚未输出内容前指数退避重试 2 次
        for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
          let retryableFailure: { code: LlmErrorCode; message: string; retryable: boolean } | undefined;
          let overflowFailure: { code: LlmErrorCode; message: string; retryable: boolean } | undefined;
          let producedOutputInAttempt = false;
          let stepPendingSilentText = "";
          let stepSilentChecked = opts.mode !== "wake";
          stepThinkingAcc.reset();
          stepStopReason = undefined;

          for await (const chunk of this.deps.chatModel.stream({
            systemPrompt,
            messages,
            tools: isWrapUpStep ? [] : tier1Tools,
            sessionId: turnSessionId,
            thinkingLevel: effectiveThinkingLevel,
            thinkingBudgetTokens: effectiveThinkingBudget,
            signal: opts.signal,
          })) {
            if (opts.signal?.aborted) {
              aborted = true;
              break;
            }
            const latestModelId = this.deps.chatModel.modelId;
            const latestProviderId = this.deps.chatModel.providerId;
            if (latestProviderId) activeProviderId = latestProviderId;
            if (latestModelId && latestModelId !== activeModelId) {
              activeModelId = latestModelId;
              maybeBroadcastModelSwitch(activeModelId, "fallback");
            }
            if (chunk.type === "thinking_delta") {
              markUserPromptSentOnce();
              stepThinkingAcc.push(chunk);
              if (chunk.delta.length > 0) {
                producedOutputInAttempt = true;
                if (stepThinking.length === 0 && fullThinking.length > 0) {
                  fullThinking += "\n\n";
                }
                stepThinking += chunk.delta;
                fullThinking += chunk.delta;
                const js = ensureJournalStep(step);
                js.thinking = (js.thinking ?? "") + chunk.delta;
                if (streamStarted) {
                  opts.callbacks?.onThinkingDelta?.(chunk.delta, step);
                } else {
                  pendingThinkingChunks.push({ delta: chunk.delta, step });
                }
              }
            } else if (chunk.type === "text_delta") {
              markUserPromptSentOnce();
              producedOutputInAttempt = true;
              stepText += chunk.delta;
              rawFullText += chunk.delta;
              if (streamStarted) {
                if (!stepSilentChecked) {
                  stepPendingSilentText += chunk.delta;
                  const couldBeSilent = couldBeSilentWakePrefix(
                    stepPendingSilentText,
                    toolCtx.pendingDoorNotes,
                  );
                  if (!couldBeSilent) {
                    stepSilentChecked = true;
                    const toEmit = stepPendingSilentText;
                    stepPendingSilentText = "";
                    pushVisibleChunk(toEmit, true);
                  }
                } else {
                  pushVisibleChunk(chunk.delta, true);
                }
              } else {
                pendingText += chunk.delta;
                const couldBeSilent = couldBeSilentWakePrefix(
                  pendingText,
                  toolCtx.pendingDoorNotes,
                );
                if (!couldBeSilent) {
                  flushWakeStart();
                }
              }
            } else if (chunk.type === "tool_call") {
              markUserPromptSentOnce();
              producedOutputInAttempt = true;
              if (!isWrapUpStep) {
                stepToolCalls.push({
                  id: chunk.id,
                  name: chunk.name,
                  arguments: chunk.args,
                  ...(chunk.thoughtSignature ? { thoughtSignature: chunk.thoughtSignature } : {}),
                });
              }
            } else if (chunk.type === "usage") {
              markUserPromptSentOnce();
              if (chunk.stopReason) stepStopReason = chunk.stopReason;
              const fallbackSum =
                (Number.isFinite(chunk.inputTokens) ? chunk.inputTokens : 0) +
                (Number.isFinite(chunk.outputTokens) ? chunk.outputTokens : 0) +
                (typeof chunk.cacheReadTokens === "number" && Number.isFinite(chunk.cacheReadTokens)
                  ? chunk.cacheReadTokens
                  : 0) +
                (typeof chunk.cacheWriteTokens === "number" && Number.isFinite(chunk.cacheWriteTokens)
                  ? chunk.cacheWriteTokens
                  : 0);
              const resolvedTotalTokens =
                Number.isFinite(chunk.totalTokens) && chunk.totalTokens > 0
                  ? Math.floor(chunk.totalTokens)
                  : Math.max(0, Math.floor(fallbackSum));
              if (resolvedTotalTokens > 0) {
                this.lastUsedTokens = resolvedTotalTokens;
              }
              lastUsage = {
                ...(activeModelId ? { model: activeModelId } : {}),
                inputTokens: chunk.inputTokens,
                outputTokens: chunk.outputTokens,
                totalTokens: resolvedTotalTokens,
                ...(chunk.cacheReadTokens !== undefined ? { cacheReadTokens: chunk.cacheReadTokens } : {}),
                ...(chunk.cacheWriteTokens !== undefined ? { cacheWriteTokens: chunk.cacheWriteTokens } : {}),
                ...(chunk.estimatedCostUsd !== undefined ? { estimatedCostUsd: chunk.estimatedCostUsd } : {}),
              };
              // 按当前实际生效模型的窗口实时算阈值（修复 DynamicChatModel 首轮与降级后窗口偏差）
              const effectiveLimit = this.computeEffectiveRolloverLimit(opts.mode);
              if (resolvedTotalTokens >= effectiveLimit) {
                thresholdReached = true;
              }
            } else if (chunk.type === "error") {
              if (chunk.code === "CONTEXT_OVERFLOW") {
                overflowFailure = { code: chunk.code, message: chunk.message, retryable: chunk.retryable };
                break;
              }
              const canRetry =
                !producedOutputInAttempt &&
                (chunk.code === "RATE_LIMITED" || chunk.code === "PROVIDER_ERROR") &&
                attempt < retryDelays.length;
              if (canRetry) {
                retryableFailure = { code: chunk.code, message: chunk.message, retryable: chunk.retryable };
              } else {
                lastError = { code: chunk.code, message: chunk.message, retryable: chunk.retryable };
                opts.callbacks?.onTurnError?.({ turnId, ...lastError });
              }
              break;
            }
          }

          if (streamStarted && stepPendingSilentText) {
            const shouldSuppressSilentStepText =
              stepToolCalls.length === 0 &&
              !lastError &&
              !aborted &&
              visibleFullText.trim().length === 0 &&
              isSilentWakeModelOutput(stepText, toolCtx.pendingDoorNotes);
            if (!shouldSuppressSilentStepText) {
              pushVisibleChunk(stepPendingSilentText, true);
            }
            stepPendingSilentText = "";
          }

          if (streamStarted) {
            flushAsideAndStickers(true);
          }
          asideFilter.reset();
          stickerParser.reset();

          if (opts.signal?.aborted) {
            aborted = true;
            break;
          }

          // Spec 01 §1.3 & §2.5：CONTEXT_OVERFLOW 且存在旧历史时，先同步收尾换段并在新段当轮自动重试一次
          if (overflowFailure) {
            const currentUserEv = opts.userEventId
              ? this.deps.events.getById(opts.userEventId)
              : null;
            const cutoffSeq = currentUserEv
              ? Math.max(0, currentUserEv.seq - 1)
              : (this.deps.events.getLatestChatEvent()?.seq ?? null);

            if (
              !overflowRecovered &&
              !producedOutputInAttempt &&
              completedToolSteps === 0 &&
              initialHistoryCount > 0 &&
              dynamicUserContent !== null
            ) {
              const roll = await this.performRollover({
                reason: "overflow",
                runWrapup: true,
                cutoffSeq,
              });
              if (roll.ok) {
                overflowRecovered = true;
                rolledOver = true;
                thresholdReached = false;
                turnSessionId = this.activeState.sessionId;
                toolCtx.sessionId = turnSessionId;
                if (currentUserEv) {
                  this.deps.events.rebindEventSessionId(currentUserEv.id, turnSessionId);
                }
                // 清空换段前采集的旧段基线/增量待提交状态，避免覆盖新段基线或把旧段 gap/漂移固化进新段
                injectedNoticeMaxId = null;
                injectedDeskMaxUpdatedAt = null;
                injectedHubMaxUpdatedAt = null;
                injectedDrawerTitlesMaxUpdatedAt = null;
                injectedHousePresenceMaxUpdatedAt = null;
                pendingBaselineSnapshot = null;
                consumedPrefixDeltaEntries = [];
                pendingAnnouncedStateLongTerm = null;
                pendingTurnEnvelope = null;
                wakeTurnEnvelope = null;
                wakeSilentEnvelope = null;

                await this.ensureContinuityFrozen();
                systemPrompt = await this.getOrBuildStaticPrefix();

                const refreshedUserEv = opts.userEventId
                  ? this.deps.events.getById(opts.userEventId)
                  : null;
                const nowMsForRetry = refreshedUserEv?.createdAt ?? this.deps.clock.now();
                let freshTurnEnvelopeText: string | null = null;
                if (opts.mode === "chat") {
                  if (!isReroll) {
                    const freshDelta = await this.collectTurnDeltaItems({
                      nowMs: nowMsForRetry,
                      tz: this.deps.clock.timeZone,
                      userLabel,
                    });
                    injectedNoticeMaxId = freshDelta.injectedNoticeMaxId;
                    injectedDeskMaxUpdatedAt = freshDelta.injectedDeskMaxUpdatedAt;
                    injectedHubMaxUpdatedAt = freshDelta.injectedHubMaxUpdatedAt;
                    injectedDrawerTitlesMaxUpdatedAt = freshDelta.injectedDrawerTitlesMaxUpdatedAt;
                    injectedHousePresenceMaxUpdatedAt = freshDelta.injectedHousePresenceMaxUpdatedAt;
                    pendingBaselineSnapshot = freshDelta.pendingBaselineSnapshot;
                    consumedPrefixDeltaEntries = freshDelta.consumedPrefixDeltaEntries;
                    pendingAnnouncedStateLongTerm = freshDelta.pendingAnnouncedStateLongTerm;
                    const freshEnvelope = buildTurnEnvelope({
                      prevInteractionMs: null,
                      nowMs: nowMsForRetry,
                      timeZone: this.deps.clock.timeZone,
                      items: freshDelta.items,
                    });
                    if (freshEnvelope) {
                      freshTurnEnvelopeText = freshEnvelope.rendered;
                      if (opts.userEventId) {
                        pendingTurnEnvelope = freshEnvelope;
                      }
                    }
                  }
                } else if (opts.mode === "wake") {
                  const freshDelta = await this.collectTurnDeltaItems({
                    nowMs: nowMsForRetry,
                    tz: this.deps.clock.timeZone,
                    userLabel,
                  });
                  injectedNoticeMaxId = freshDelta.injectedNoticeMaxId;
                  injectedDeskMaxUpdatedAt = freshDelta.injectedDeskMaxUpdatedAt;
                  injectedHubMaxUpdatedAt = freshDelta.injectedHubMaxUpdatedAt;
                  injectedDrawerTitlesMaxUpdatedAt = freshDelta.injectedDrawerTitlesMaxUpdatedAt;
                  injectedHousePresenceMaxUpdatedAt = freshDelta.injectedHousePresenceMaxUpdatedAt;
                  pendingBaselineSnapshot = freshDelta.pendingBaselineSnapshot;
                  consumedPrefixDeltaEntries = freshDelta.consumedPrefixDeltaEntries;
                  pendingAnnouncedStateLongTerm = freshDelta.pendingAnnouncedStateLongTerm;
                  wakeTurnEnvelope = buildTurnEnvelope({
                    prevInteractionMs: null,
                    nowMs: nowMsForRetry,
                    timeZone: this.deps.clock.timeZone,
                    items: freshDelta.items,
                  });
                  wakeSilentEnvelope = buildTurnEnvelope({
                    prevInteractionMs: null,
                    nowMs: nowMsForRetry,
                    timeZone: this.deps.clock.timeZone,
                    items: [],
                  });
                  freshTurnEnvelopeText = wakeTurnEnvelope?.rendered ?? null;
                }
                const rawRetrySnapshot = refreshedUserEv?.metadata?.cinemaSnapshot;
                const retryCinemaSnapshot =
                  (rawRetrySnapshot &&
                  typeof rawRetrySnapshot === "object" &&
                  !Array.isArray(rawRetrySnapshot)
                    ? (rawRetrySnapshot as object)
                    : undefined) ?? wakeCinemaSnapshot;
                const rawRetryShare = refreshedUserEv?.metadata?.userShare;
                const retryUserShare =
                  rawRetryShare &&
                  typeof rawRetryShare === "object" &&
                  !Array.isArray(rawRetryShare) &&
                  typeof (rawRetryShare as { content?: unknown }).content === "string"
                    ? {
                        title:
                          typeof (rawRetryShare as { title?: unknown }).title === "string"
                            ? (rawRetryShare as { title: string }).title
                            : "未命名便签",
                        content: (rawRetryShare as { content: string }).content,
                        ...(Array.isArray((rawRetryShare as { images?: unknown }).images)
                          ? {
                              images: ((rawRetryShare as { images: unknown[] }).images).filter(
                                (x): x is string => typeof x === "string" && x.trim().length > 0,
                              ),
                            }
                          : {}),
                      }
                    : undefined;
                const freshDynamic = await this.buildDynamicUserMessage({
                  mode: opts.mode,
                  turnId,
                  userEventId: opts.userEventId,
                  userText: opts.userText ?? "",
                  userLabel,
                  ...(freshTurnEnvelopeText ? { turnEnvelope: freshTurnEnvelopeText } : {}),
                  recentTurns: [],
                  stickerId: opts.stickerId,
                  attachments: opts.attachments,
                  videoClip: opts.videoClip,
                  voiceClip: opts.voiceClip,
                  ...(retryUserShare ? { userShare: retryUserShare } : {}),
                  urgent: opts.urgent,
                  wakeReason: opts.wakeReason,
                  activityHint: opts.activityHint,
                  ...(retryCinemaSnapshot ? { replayActivitySnapshot: retryCinemaSnapshot } : {}),
                  ...(!retryCinemaSnapshot ? { skipLiveActivityFetch: true } : {}),
                  signal: opts.signal,
                });
                dynamicUserContent = freshDynamic.content;
                injectedDoorNoteMaxId = freshDynamic.injectedDoorNoteMaxId;
                deliveredDueKeys = freshDynamic.deliveredDueKeys;
                recallCount = freshDynamic.recallCount;
                messages = [
                  { role: "user", content: dynamicUserContent, timestamp: this.deps.clock.now() },
                ];
                initialHistoryCount = 0;
                retryStepAfterOverflow = true;
                break;
              }
            } else if (completedToolSteps > 0) {
              // 多步工具调用中途溢出：同步换段且禁用溢出检查点，避免重试陷入同载荷死循环
              overflowCheckpointDisabled = true;
              const roll = await this.performRollover({
                reason: "overflow",
                runWrapup: true,
                cutoffSeq,
              });
              if (roll.ok) {
                rolledOver = true;
                if (currentUserEv) {
                  this.deps.events.rebindEventSessionId(currentUserEv.id, this.activeState.sessionId);
                }
              }
            }

            lastError = overflowFailure;
            opts.callbacks?.onTurnError?.({ turnId, ...lastError });
            break;
          }

          if (retryableFailure) {
            await sleepWithAbort(retryDelays[attempt], opts.signal);
            continue;
          }
          break;
        }

        if (retryStepAfterOverflow) {
          step -= 1;
          continue;
        }

        if (lastError || aborted) break;

        // 无论首步还是工具步后，只要模型流意外静默断开（无正文、无新工具调用、无正常 stopReason，即使此前吐出过半截 thinking），均转判可重试错误而非误落盘半成品或静默吞错
        if (
          stepToolCalls.length === 0 &&
          stepText.length === 0 &&
          !stepStopReason
        ) {
          lastError = {
            code: "PROVIDER_ERROR",
            message:
              completedToolSteps > 0
                ? "模型在工具调用后中断返回，未能完成回复，请重试"
                : "模型中断返回，未能生成回复正文，请重试",
            retryable: true,
          };
          opts.callbacks?.onTurnError?.({ turnId, ...lastError });
          break;
        }

        if (stepStopReason === "length" && stepToolCalls.length === 0) {
          const emptyWholeTurn =
            visibleFullText.trim().length === 0 &&
            toolCtx.expressions.length === 0 &&
            (toolCtx.shares?.length ?? 0) === 0;
          const emptyPostToolStep = completedToolSteps > 0 && stepText.trim().length === 0;
          if (emptyWholeTurn || emptyPostToolStep) {
            lastError = {
              code: "PROVIDER_ERROR",
              message:
                "模型输出达到上限被截断，未能生成回复正文（可在设置中调大该模型的 maxTokens 或降低思考深度）",
              retryable: true,
            };
            opts.callbacks?.onTurnError?.({ turnId, ...lastError });
            break;
          }
          truncated = true;
        }

        // 单轮多步工具循环：完整保留本步 thinking + signature（含多思考块与模型元信息）发回模型，并将工具调用与返回原样落库
        if (!isWrapUpStep && stepToolCalls.length > 0) {
          // 唤醒轮一旦进入实质工具调用即刻转入前台可见态，先补推 turn.start、冲刷并复位本步缓冲再广播 turn.tool，避免前序 <aside> 污染后续步
          flushWakeStart({ flushStepBuffers: true });
          hadToolStepsInTurn = true;
          messages.push({
            role: "assistant",
            content: stepText,
            ...stepThinkingAcc.toAssistantFields(),
            toolCalls: stepToolCalls,
            ...(activeModelId ? { model: activeModelId } : {}),
            ...(activeProviderId ? { provider: activeProviderId } : {}),
            timestamp: this.deps.clock.now(),
          });

          const stepToolResults: Array<{ tc: ChatToolCall; ok: boolean; output: string }> = [];
          for (const tc of stepToolCalls) {
            const innerName =
              tc.name === "tool_call" && typeof tc.arguments.name === "string"
                ? tc.arguments.name.trim()
                : tc.name;
            const innerArgs =
              tc.name === "tool_call" &&
              tc.arguments.arguments &&
              typeof tc.arguments.arguments === "object" &&
              !Array.isArray(tc.arguments.arguments)
                ? (tc.arguments.arguments as Record<string, unknown>)
                : tc.arguments;
            const isEmbodiedOnly = tc.name === "express";
            const isPrivateFsOp =
              ((innerName === "fs_list" ||
                innerName === "fs_read" ||
                innerName === "fs_write" ||
                innerName === "fs_edit") &&
                innerArgs.space === "private") ||
              (innerName === "fs_move" &&
                (innerArgs.from_space === "private" || innerArgs.to_space === "private"));
            const isDeskWriteOp =
              ((innerName === "fs_write" || innerName === "fs_edit") &&
                (innerArgs.space === "desk" ||
                  (!innerArgs.space &&
                    typeof innerArgs.path === "string" &&
                    !innerArgs.path.trim().startsWith("/") &&
                    !innerArgs.path.trim().startsWith("~")))) ||
              (innerName === "fs_move" && innerArgs.to_space === "desk");
            const toolKind: "general" | "screen" | "audio" =
              innerName === "look_at_screen" ? "screen" : "general";
            const summaryToolName = isPrivateFsOp ? "drawer_private" : innerName;
            let toolLabel = formatToolActionLabel(innerName, opts.mode);
            if (isDeskWriteOp && innerName === "fs_move") {
              const prefix = opts.mode === "wake" ? "趁你不在，" : "";
              toolLabel = `${prefix}在书桌上放了一份内容`;
            } else if (isPrivateFsOp) {
              const prefix = opts.mode === "wake" ? "趁你不在，" : "";
              if (innerName === "fs_write" || innerName === "fs_edit") {
                toolLabel = `${prefix}往抽屉里写了一点东西`;
              } else if (innerName === "fs_move") {
                toolLabel = `${prefix}整理了一下抽屉`;
              } else {
                toolLabel = `${prefix}翻看了自己的抽屉`;
              }
            } else if (isDeskWriteOp) {
              const prefix = opts.mode === "wake" ? "趁你不在，" : "";
              toolLabel = `${prefix}在书桌上放了一份内容`;
            } else if (innerName === "cinema.get_frame_at") {
              const prog = typeof innerArgs.progress === "string" ? innerArgs.progress.trim() : "";
              const secAgo =
                typeof innerArgs.seconds_ago === "number" && Number.isFinite(innerArgs.seconds_ago)
                  ? Math.max(0, Math.floor(innerArgs.seconds_ago))
                  : 0;
              const wantAudio = innerArgs.include_audio === true;
              const suffix = wantAudio ? "画面与剧声" : "画面";
              if (prog) {
                toolLabel = `回看 ${prog} ${suffix}`;
              } else if (secAgo > 0) {
                toolLabel = `回看 ${secAgo} 秒前${suffix}`;
              } else if (wantAudio) {
                toolLabel = "回看了刚才的画面与剧声";
              }
            }
            const outboundMcpDetail = !isPrivateFsOp
              ? buildOutboundMcpDetail(innerName, innerArgs)
              : undefined;
            if (!isEmbodiedOnly) {
              const runningProgress: ToolProgressEvent = {
                turnId,
                callId: tc.id,
                name: summaryToolName,
                label: toolLabel,
                kind: toolKind,
                status: "running",
                step,
                ...(outboundMcpDetail ? { detail: outboundMcpDetail } : {}),
              };
              upsertLiveToolProgress(runningProgress);
              opts.callbacks?.onToolProgress?.(runningProgress);
            }

            const prevDeskCardCount = toolCtx.deskCards?.length ?? 0;
            const result = await this.deps.registry.invoke(tc.name, tc.arguments, toolCtx);
            stepToolResults.push({ tc, ok: result.ok, output: result.output });
            recordedToolCalls.push(
              isPrivateFsOp
                ? {
                    id: tc.id,
                    name: "drawer_private",
                    arguments: { space: "private" },
                    ok: result.ok,
                    output: result.ok ? "[私密抽屉操作已完成]" : "[私密抽屉操作未成功]",
                  }
                : {
                    id: tc.id,
                    name: tc.name,
                    arguments: tc.arguments,
                    ok: result.ok,
                    output: result.output,
                  },
            );
            const emittedDeskCard =
              result.ok &&
              isDeskWriteOp &&
              (toolCtx.deskCards?.length ?? 0) >= prevDeskCardCount &&
              (toolCtx.deskCards?.length ?? 0) > 0;
            if (!isEmbodiedOnly) {
              const finalLabel =
                !isPrivateFsOp && typeof result.previewLabel === "string" && result.previewLabel.trim()
                  ? result.previewLabel.trim()
                  : toolLabel;
              const previewImageUrl =
                !isPrivateFsOp &&
                result.ok &&
                typeof result.previewImageUrl === "string" &&
                result.previewImageUrl.trim()
                  ? result.previewImageUrl.trim()
                  : undefined;
              const previewAudioUrl =
                !isPrivateFsOp &&
                result.ok &&
                typeof result.previewAudioUrl === "string" &&
                result.previewAudioUrl.trim()
                  ? result.previewAudioUrl.trim()
                  : undefined;
              const previewDurationSec =
                previewAudioUrl &&
                typeof result.previewDurationSec === "number" &&
                Number.isFinite(result.previewDurationSec) &&
                result.previewDurationSec > 0
                  ? Math.round(result.previewDurationSec)
                  : undefined;
              // Spec 09：Psyber 写入/搬上共享书桌成功后直出可点开 DeskCard，不再藏入灰色工具手账折卡
              if (!emittedDeskCard) {
                const summaryEntry: JournalStepTool = {
                  name: summaryToolName,
                  label: finalLabel,
                  ok: result.ok,
                  kind: toolKind,
                  ...(previewImageUrl ? { previewImageUrl } : {}),
                  ...(previewAudioUrl ? { previewAudioUrl } : {}),
                  ...(previewDurationSec !== undefined ? { previewDurationSec } : {}),
                  ...(outboundMcpDetail ? { detail: outboundMcpDetail } : {}),
                };
                toolSummary.push(summaryEntry);
                ensureJournalStep(step).tools.push(summaryEntry);
              }
              const doneProgress: ToolProgressEvent = {
                turnId,
                callId: tc.id,
                name: summaryToolName,
                label: finalLabel,
                kind: toolKind,
                status: result.ok ? "done" : "error",
                step,
                ...(previewImageUrl ? { previewImageUrl } : {}),
                ...(previewAudioUrl ? { previewAudioUrl } : {}),
                ...(previewDurationSec !== undefined ? { previewDurationSec } : {}),
                ...(outboundMcpDetail ? { detail: outboundMcpDetail } : {}),
              };
              upsertLiveToolProgress(doneProgress);
              toolProgress.push(doneProgress);
              opts.callbacks?.onToolProgress?.(doneProgress);
            }
            // Spec 01 §2.2：tool_result 绝不重复追加 <runtime_context>
            messages.push({
              role: "toolResult",
              toolCallId: tc.id,
              toolName: tc.name,
              content: result.output,
              ...(result.images && result.images.length > 0 ? { images: result.images } : {}),
              ...(result.audios && result.audios.length > 0 ? { audios: result.audios } : {}),
              ...(result.videos && result.videos.length > 0 ? { videos: result.videos } : {}),
              isError: !result.ok,
              timestamp: this.deps.clock.now(),
            });
          }

          // 暂存本步 tool_step 与 tool_result，待本轮最终落盘（含 silent / aborted）前再按序写入 events，避免中途报错遗留孤儿工具行
          pendingToolSteps.push({
            step,
            content: stepText,
            thinking: stepThinking || null,
            ...(activeModelId ? { model: activeModelId } : {}),
            ...(activeProviderId ? { provider: activeProviderId } : {}),
            toolCalls: stepToolCalls,
            toolResults: stepToolResults.map((item) => ({
              toolCallId: item.tc.id,
              toolName: item.tc.name,
              arguments: item.tc.arguments,
              ok: item.ok,
              output: item.output,
            })),
          });

          committedText = visibleFullText;
          committedBlocks = turnBlocks.map((b) => ({ ...b }));
          committedSawAnyStickerTag = sawAnyStickerTag;
          committedAside = turnAside;
          committedSawAnyAsideTag = sawAnyAsideTag;
          committedThinking = fullThinking;
          completedToolSteps = step + 1;
          continue;
        }

        lastStepText = stepText;
        lastStepBlocks = compactMessageBlocks(currentStepBlocks);
        break;
      }

      const flushPendingDoorUpdates = (): number | null => {
        let maxSeq: number | null = null;
        if (toolCtx.pendingDoorUpdates && toolCtx.pendingDoorUpdates.length > 0) {
          for (const upd of toolCtx.pendingDoorUpdates) {
            const { event: doorEv } = this.deps.events.append({
              sessionId: turnSessionId,
              turnId,
              role: "system",
              kind: "door.updated",
              content: upd.content,
              metadata: { from: upd.from, to: upd.to, note: upd.note },
            });
            maxSeq = maxSeq === null ? doorEv.seq : Math.max(maxSeq, doorEv.seq);
            opts.callbacks?.onSystemNoticePersisted?.(doorEv);
          }
          toolCtx.pendingDoorUpdates.length = 0;
        }
        if (toolCtx.pendingSystemNotices && toolCtx.pendingSystemNotices.length > 0) {
          for (const notice of toolCtx.pendingSystemNotices) {
            const { event: noticeEv } = this.deps.events.append({
              sessionId: turnSessionId,
              turnId,
              role: "system",
              kind: notice.kind,
              content: notice.content,
              metadata: notice.metadata ?? null,
            });
            maxSeq = maxSeq === null ? noticeEv.seq : Math.max(maxSeq, noticeEv.seq);
            opts.callbacks?.onSystemNoticePersisted?.(noticeEv);
          }
          toolCtx.pendingSystemNotices.length = 0;
        }
        if (toolCtx.pendingDoorNotes && toolCtx.pendingDoorNotes.length > 0) {
          for (const note of toolCtx.pendingDoorNotes) {
            const { event: noteEv } = this.deps.events.append({
              sessionId: turnSessionId,
              turnId,
              role: "assistant",
              kind: "door_note",
              content: note.content,
            });
            maxSeq = maxSeq === null ? noteEv.seq : Math.max(maxSeq, noteEv.seq);
            opts.callbacks?.onDoorNotePersisted?.(noteEv);
          }
          toolCtx.pendingDoorNotes.length = 0;
        }
        return maxSeq;
      };

      // 仅在已知本轮是否消费了上一笔 prefixDelta 后同步 Static Prefix 文件变更，修复 A -> B -> A 回退漏通知
      const syncStaticPrefixDelta = async () => {
        if (lastError) return;
        const today = localDay(this.deps.clock.now(), this.deps.clock.timeZone);
        for (const rel of toolCtx.touchedMemoryPaths) {
          if (STATIC_PREFIX_PATHS.has(rel)) {
            const raw = await readOptionalMemoryFile(this.deps.dataDir, rel);
            if (rel === "core/state.md") {
              // 短期状态走 <session_baseline> 与漂移检测，仅长期主线相对最近已播报值变化（含清空/改回）才进增量
              const latestLongTerm = raw ? splitStateMarkdown(raw, today).longTerm : null;
              if (latestLongTerm !== this.lastAnnouncedStateLongTerm) {
                this.prefixDelta.set(rel, latestLongTerm ?? "（当前已无进行中的长线）");
                this.prefixDeltaStateLongTerm = latestLongTerm;
              } else {
                this.prefixDelta.delete(rel);
                this.prefixDeltaStateLongTerm = this.lastAnnouncedStateLongTerm;
              }
              continue;
            }
            const prevBody = this.lastAnnouncedPrefixBodies.get(rel) ?? null;
            if (raw !== prevBody) {
              if (raw) this.prefixDelta.set(rel, raw);
              else this.prefixDelta.delete(rel);
            } else {
              this.prefixDelta.delete(rel);
            }
          }
        }
      };

      // 仅当本轮未报错且实际写入 memory/ 时才精准 Git 提交（报错轮保留触碰记录待断点重试一并提交）
      const touched = Array.from(toolCtx.touchedMemoryPaths);
      if (!lastError && touched.length > 0) {
        await commitMemoryPaths(this.deps.dataDir, touched, `memory(turn): ${turnId}`);
        if (touched.includes("core/self.md") || touched.includes("core/user.md")) {
          const updatedIdentity = await readIdentityProfile(
            this.deps.dataDir,
            this.deps.clock.now(),
            this.deps.clock.timeZone,
          );
          opts.callbacks?.onIdentityUpdated?.(updatedIdentity);
        }
      }

      const shareCount = toolCtx.shares?.length ?? 0;
      const deskCardCount = toolCtx.deskCards?.length ?? 0;
      const musicHandoverCount = toolCtx.musicHandovers?.length ?? 0;
      const drawerRequestCount = toolCtx.drawerRequests?.length ?? 0;
      const scheduleCardCount = toolCtx.scheduleCards?.length ?? 0;
      const cinemaProposalCount = toolCtx.cinemaProposals?.length ?? 0;
      const watchInviteCount = toolCtx.watchInvites?.length ?? 0;

      // wake 静默判定：基于真实可见输出/非文本块与最后一步文本，避免跨步拼接的前序 <aside> 误吞后续正式回复
      const hasVisibleOutput =
        visibleFullText.trim().length > 0 || turnBlocks.some((b) => b.type !== "text");
      const silenceCandidateText = hadToolStepsInTurn ? lastStepText : rawFullText;
      const isSilent =
        opts.mode === "wake" &&
        !lastError &&
        !aborted &&
        !hasVisibleOutput &&
        watchInviteCount === 0 &&
        (isSilentWakeModelOutput(silenceCandidateText, toolCtx.pendingDoorNotes) ||
          (silenceCandidateText.trim() === "" &&
            toolCtx.expressions.length === 0 &&
            shareCount === 0 &&
            deskCardCount === 0 &&
            musicHandoverCount === 0 &&
            drawerRequestCount === 0 &&
            scheduleCardCount === 0 &&
            cinemaProposalCount === 0));

      // Spec 01 §2.2：只要交互/唤醒轮正常完成（含 wake [SILENT]），推进 door_notes_read 游标
      if (!lastError && !aborted && injectedDoorNoteMaxId) {
        this.deps.events.setCursor("door_notes_read", injectedDoorNoteMaxId);
        opts.callbacks?.onDoorNotesRead?.(injectedDoorNoteMaxId);
      }

      let auditEventsFlushed = false;
      const flushTurnAuditEvents = (silentWake = false) => {
        if (auditEventsFlushed) return;
        auditEventsFlushed = true;
        if (opts.mode === "wake") {
          const wakeReasonText = opts.wakeReason ?? "定时心跳";
          const wakeMeta: Record<string, unknown> = {
            wakeReason: wakeReasonText,
            wakePhrase: formatCoarseWakePhrase(wakeReasonText),
          };
          if (wakeCinemaSnapshot) {
            wakeMeta.cinemaSnapshot = wakeCinemaSnapshot;
          }
          // 静默唤醒不推进游标，绝不能把未消费增量事件列表永久固化进 wake_trigger 历史
          const envToPersist = silentWake ? wakeSilentEnvelope : wakeTurnEnvelope;
          if (envToPersist) {
            wakeMeta.turnEnvelope = envToPersist;
          } else if (wakeTimeHint) {
            wakeMeta.timeHint = wakeTimeHint;
          }
          const { event: wakeTriggerEv } = this.deps.events.append({
            sessionId: turnSessionId,
            turnId,
            role: "user",
            kind: "wake_trigger",
            content: wakeReasonText,
            metadata: wakeMeta,
          });
          opts.callbacks?.onWakeTriggerPersisted?.(wakeTriggerEv);
        }
        for (const pin of pendingLessonPins) {
          this.deps.events.append({
            sessionId: turnSessionId,
            turnId,
            groupId: opts.groupId ?? null,
            version: opts.version ?? 1,
            role: "system",
            kind: "lesson_pin",
            content: pin.body,
            metadata: {
              cardPath: pin.path,
              path: pin.path,
              title: pin.title,
              updatedAt: pin.updatedAt,
              ...(opts.userEventId ? { userEventId: opts.userEventId } : {}),
            },
          });
        }
        pendingLessonPins.length = 0;
        for (const stepRec of pendingToolSteps) {
          this.deps.events.append({
            sessionId: turnSessionId,
            turnId,
            groupId: opts.groupId ?? null,
            version: opts.version ?? 1,
            role: "assistant",
            kind: "tool_step",
            content: stepRec.content,
            thinking: stepRec.thinking,
            metadata: {
              step: stepRec.step,
              ...(stepRec.model ? { model: stepRec.model } : {}),
              ...(stepRec.provider ? { provider: stepRec.provider } : {}),
              toolCalls: stepRec.toolCalls,
            },
          });
          for (const item of stepRec.toolResults) {
            this.deps.events.append({
              sessionId: turnSessionId,
              turnId,
              groupId: opts.groupId ?? null,
              version: opts.version ?? 1,
              role: "tool",
              kind: "tool_result",
              content: item.output,
              metadata: {
                step: stepRec.step,
                toolCallId: item.toolCallId,
                toolName: item.toolName,
                arguments: item.arguments,
                ok: item.ok,
              },
            });
          }
        }
        pendingToolSteps.length = 0;
      };

      if (isSilent) {
        await syncStaticPrefixDelta();
        flushTurnAuditEvents(true);
        const nonEmptyJournalSteps = journalSteps.filter(
          (s) => (s.thinking && s.thinking.trim().length > 0) || s.tools.length > 0,
        );
        const wakeCategories = categorizeWakeTools(toolSummary.map((t) => t.name));
        const silentMeta: Record<string, unknown> = {
          silent: true,
          ownTime: true,
          wakeReason: opts.wakeReason ?? "定时心跳",
        };
        if (wakeCategories.length > 0) silentMeta.wakeCategories = wakeCategories;
        if (recordedToolCalls.length > 0) silentMeta.toolCalls = recordedToolCalls;
        if (toolSummary.length > 0) silentMeta.toolSummary = toolSummary;
        if (nonEmptyJournalSteps.length > 0) silentMeta.journalSteps = nonEmptyJournalSteps;
        if (activeModelId) silentMeta.model = activeModelId;
        if (lastUsage) silentMeta.usage = lastUsage;
        if (recallCount > 0) silentMeta.recallCount = recallCount;
        // 静默唤醒轮仍可能触发过通知类工具并已发出实时 SSE，账本元数据需同步留痕以免前后端状态脱节
        if (drawerRequestCount > 0 && toolCtx.drawerRequests) {
          silentMeta.drawerRequests = toolCtx.drawerRequests.slice(0, 10);
        }
        if (scheduleCardCount > 0 && toolCtx.scheduleCards) {
          silentMeta.scheduleCards = toolCtx.scheduleCards.slice(0, 10);
        }
        if (cinemaProposalCount > 0 && toolCtx.cinemaProposals) {
          silentMeta.cinemaProposals = toolCtx.cinemaProposals.slice(0, 10);
        }
        const silentSplit = splitTrailingAside(silenceCandidateText);
        const silentSawAside = sawAnyAsideTag || silentSplit.sawAsideTag;
        const splitAsideTrimmed = (silentSplit.aside ?? "").trim();
        let silentAsideValue = sawAnyAsideTag && turnAside !== null ? turnAside.trim() : "";
        if (!sawAnyAsideTag && splitAsideTrimmed) {
          silentAsideValue = splitAsideTrimmed;
        } else if (
          sawAnyAsideTag &&
          splitAsideTrimmed &&
          !silentAsideValue.split("\n").includes(splitAsideTrimmed)
        ) {
          silentAsideValue = silentAsideValue
            ? `${silentAsideValue}\n${splitAsideTrimmed}`
            : splitAsideTrimmed;
        }
        if (silentSawAside) {
          silentMeta.aside = silentAsideValue.trim();
        }
        const { event: silentEvent } = this.deps.events.append({
          sessionId: turnSessionId,
          turnId,
          role: "assistant",
          kind: "wake",
          content: "[SILENT]",
          thinking: fullThinking || null,
          metadata: silentMeta,
        });
        opts.callbacks?.onAssistantPersisted?.(silentEvent);
        this.flushPendingInitialBaseline();
        const flushedMaxSeq = flushPendingDoorUpdates();
        if (thresholdReached) {
          const roll = await this.performRollover({
            reason: "threshold",
            runWrapup: true,
            cutoffSeq: flushedMaxSeq !== null ? Math.max(silentEvent.seq, flushedMaxSeq) : silentEvent.seq,
          });
          if (roll.ok) rolledOver = true;
        }
        opts.callbacks?.onTurnSilence?.({ turnId, ownTime: opts.mode === "wake" });
        return {
          turnId,
          sessionId: turnSessionId,
          message: silentEvent,
          text: "",
          thinking: fullThinking,
          recallCount,
          aborted: false,
          silent: true,
          rolledOver,
          touchedMemoryPaths: touched,
        };
      }

      if (
        !lastError &&
        !streamStarted &&
        (rawFullText.trim().length > 0 ||
          toolCtx.expressions.length > 0 ||
          shareCount > 0 ||
          musicHandoverCount > 0 ||
          drawerRequestCount > 0 ||
          scheduleCardCount > 0 ||
          cinemaProposalCount > 0 ||
          watchInviteCount > 0)
      ) {
        flushWakeStart();
        flushAsideAndStickers(true);
      }

      const compactedBlocks = compactMessageBlocks(turnBlocks);
      const hasNonTextBlocks = compactedBlocks.some((b) => b.type !== "text");
      const finalVisibleText = hasNonTextBlocks
        ? renderBlocksPlainText(compactedBlocks)
        : sawAnyStickerTag
          ? visibleFullText.trim()
          : sawAnyAsideTag
            ? visibleFullText.trimEnd()
            : visibleFullText;
      const normalizedAside = typeof turnAside === "string" ? turnAside.trim() : "";

      // Spec 02 §2.2 & Spec 09 §4.3：仅在非静默完成时推进 events_notice 与 desk_seen_at 游标
      const producedNonSilentTurn =
        !lastError &&
        !aborted &&
        (finalVisibleText.trim().length > 0 ||
          toolCtx.expressions.length > 0 ||
          shareCount > 0 ||
          deskCardCount > 0 ||
          musicHandoverCount > 0 ||
          drawerRequestCount > 0 ||
          scheduleCardCount > 0 ||
          cinemaProposalCount > 0 ||
          watchInviteCount > 0 ||
          recordedToolCalls.length > 0);
      if (producedNonSilentTurn && injectedNoticeMaxId) {
        this.deps.events.setCursor("events_notice", injectedNoticeMaxId);
      }
      if (producedNonSilentTurn && injectedDeskMaxUpdatedAt !== null) {
        this.deps.events.setCursor("desk_seen_at", String(injectedDeskMaxUpdatedAt));
      }
      if (producedNonSilentTurn && injectedHubMaxUpdatedAt !== null) {
        this.deps.events.setCursor("hub_seen_at", String(injectedHubMaxUpdatedAt));
      }
      if (producedNonSilentTurn && injectedDrawerTitlesMaxUpdatedAt !== null) {
        this.deps.events.setCursor(
          "user_drawer_titles_seen_at",
          String(injectedDrawerTitlesMaxUpdatedAt),
        );
      }
      if (producedNonSilentTurn && injectedHousePresenceMaxUpdatedAt !== null) {
        this.deps.events.setCursor(
          "house_presence_seen_at",
          String(injectedHousePresenceMaxUpdatedAt),
        );
      }
      if (producedNonSilentTurn && pendingBaselineSnapshot) {
        this.sessionBaselineSnapshot = pendingBaselineSnapshot;
      }
      if (producedNonSilentTurn) {
        if (this.pendingInitialBaselinePersist) {
          this.flushPendingInitialBaseline(pendingBaselineSnapshot);
        } else if (pendingBaselineSnapshot && this.shouldPersistSessionBaseline()) {
          this.activeState = {
            ...this.activeState,
            sessionBaselineSnapshot: pendingBaselineSnapshot,
          };
          this.deps.events.setActiveSessionState(this.activeState);
        }
      }
      if (producedNonSilentTurn && consumedPrefixDeltaEntries.length > 0) {
        for (const [k, v] of consumedPrefixDeltaEntries) {
          this.lastAnnouncedPrefixBodies.set(k, v);
          if (this.prefixDelta.get(k) === v) {
            this.prefixDelta.delete(k);
          }
        }
      }
      if (producedNonSilentTurn && pendingAnnouncedStateLongTerm?.set) {
        this.lastAnnouncedStateLongTerm = pendingAnnouncedStateLongTerm.value;
      }
      if (
        producedNonSilentTurn &&
        opts.mode === "chat" &&
        !isReroll &&
        opts.userEventId &&
        pendingTurnEnvelope
      ) {
        this.deps.events.setTurnEnvelope(opts.userEventId, pendingTurnEnvelope);
      }
      await syncStaticPrefixDelta();

      // chat 模式仅输出 <aside> 且无任何可见正文/表达/卡片/工具动作时，不向时间线落一条空消息气泡
      if (
        opts.mode === "chat" &&
        !lastError &&
        !aborted &&
        finalVisibleText.trim().length === 0 &&
        normalizedAside.length > 0 &&
        toolCtx.expressions.length === 0 &&
        shareCount === 0 &&
        deskCardCount === 0 &&
        musicHandoverCount === 0 &&
        drawerRequestCount === 0 &&
        scheduleCardCount === 0 &&
        cinemaProposalCount === 0 &&
        watchInviteCount === 0 &&
        recordedToolCalls.length === 0
      ) {
        lastError = {
          code: "PROVIDER_ERROR",
          message: "模型仅输出了心里话而未生成可见回复，请重试",
          retryable: true,
        };
        opts.callbacks?.onTurnError?.({ turnId, ...lastError });
      }

      let persisted: StoredEvent | null = null;
      if (
        !lastError &&
        (finalVisibleText.length > 0 ||
          toolCtx.expressions.length > 0 ||
          shareCount > 0 ||
          deskCardCount > 0 ||
          musicHandoverCount > 0 ||
          drawerRequestCount > 0 ||
          scheduleCardCount > 0 ||
          cinemaProposalCount > 0 ||
          watchInviteCount > 0 ||
          recordedToolCalls.length > 0 ||
          fullThinking.length > 0 ||
          aborted)
      ) {
        const nonEmptyJournalSteps = journalSteps.filter(
          (s) => (s.thinking && s.thinking.trim().length > 0) || s.tools.length > 0,
        );
        const metadata: Record<string, unknown> = {};
        if (opts.userEventId) metadata.inReplyTo = opts.userEventId;
        if (opts.mode === "wake") {
          metadata.ownTime = true;
          metadata.wakeReason = opts.wakeReason ?? "定时心跳";
          const wakeCategories = categorizeWakeTools(toolSummary.map((t) => t.name));
          if (wakeCategories.length > 0) metadata.wakeCategories = wakeCategories;
        }
        if (hadToolStepsInTurn && lastStepText !== rawFullText) {
          const sanitizedFinalStep = sawAnyStickerTag
            ? renderBlocksForHistory(lastStepBlocks)
            : splitTrailingAside(lastStepText).visible.trimEnd();
          metadata.finalStepText = sanitizedFinalStep;
        }
        if (hasNonTextBlocks) metadata.blocks = compactedBlocks;
        if (normalizedAside.length > 0) metadata.aside = normalizedAside;
        if (toolCtx.expressions.length > 0) metadata.expressions = toolCtx.expressions;
        if (shareCount > 0 && toolCtx.shares) metadata.shares = toolCtx.shares;
        if (deskCardCount > 0 && toolCtx.deskCards) metadata.deskCards = toolCtx.deskCards.slice(0, 20);
        if (musicHandoverCount > 0 && toolCtx.musicHandovers) {
          metadata.musicHandovers = toolCtx.musicHandovers.slice(0, 10);
        }
        if (drawerRequestCount > 0 && toolCtx.drawerRequests) {
          metadata.drawerRequests = toolCtx.drawerRequests.slice(0, 10);
        }
        if (scheduleCardCount > 0 && toolCtx.scheduleCards) {
          metadata.scheduleCards = toolCtx.scheduleCards.slice(0, 10);
        }
        if (cinemaProposalCount > 0 && toolCtx.cinemaProposals) {
          metadata.cinemaProposals = toolCtx.cinemaProposals.slice(0, 10);
        }
        if (watchInviteCount > 0 && toolCtx.watchInvites) {
          metadata.watchInvites = toolCtx.watchInvites.slice(0, 10);
        }
        if (recordedToolCalls.length > 0) metadata.toolCalls = recordedToolCalls;
        if (toolSummary.length > 0) metadata.toolSummary = toolSummary;
        if (nonEmptyJournalSteps.length > 0) metadata.journalSteps = nonEmptyJournalSteps;
        if (activeModelId) metadata.model = activeModelId;
        if (lastUsage) metadata.usage = lastUsage;
        if (recallCount > 0) metadata.recallCount = recallCount;
        if (aborted) metadata.aborted = true;
        if (truncated) metadata.truncated = true;
        flushTurnAuditEvents();
        const { event } = this.deps.events.append({
          sessionId: turnSessionId,
          turnId,
          groupId: opts.groupId ?? null,
          version: opts.version ?? 1,
          role: "assistant",
          kind: opts.mode === "wake" ? "wake" : "chat",
          content: finalVisibleText,
          thinking: fullThinking || null,
          metadata: Object.keys(metadata).length > 0 ? metadata : null,
        });
        persisted = event;
        opts.callbacks?.onAssistantPersisted?.(event);
        if (!aborted && deliveredDueKeys.length > 0) {
          this.deps.scheduleProvider?.commitDueInline?.(deliveredDueKeys);
        }
        if (opts.mode === "chat" && !aborted) {
          this.deps.scheduleProvider?.onAssistantReplied?.();
        }
        if (activeModelId) {
          this.lastAssistantModel = activeModelId;
        }
      }

      const errorCheckpoint = lastError ? buildCheckpoint() : undefined;

      // 门状态/个签系统提示仅在本轮未报错落盘后写入，保证时间线时序为「思考/操作/回复 → 门状态变更」；
      // 报错轮若存在断点检查点，暂存待重试成功后再落盘；无检查点的首步报错也不提前写出孤立系统提示。
      let flushedMaxSeq: number | null = null;
      if (!lastError) {
        flushedMaxSeq = flushPendingDoorUpdates();
      }

      if (!lastError && thresholdReached) {
        const baseCutoffSeq =
          persisted?.seq ??
          (opts.userEventId ? this.deps.events.getById(opts.userEventId)?.seq : null) ??
          this.deps.events.getLatestChatEvent()?.seq ??
          null;
        const cutoffSeq =
          baseCutoffSeq !== null && flushedMaxSeq !== null
            ? Math.max(baseCutoffSeq, flushedMaxSeq)
            : (flushedMaxSeq ?? baseCutoffSeq);
        const roll = await this.performRollover({
          reason: "threshold",
          runWrapup: true,
          cutoffSeq,
        });
        if (roll.ok) rolledOver = true;
      }

      if (!lastError) {
        opts.callbacks?.onTurnDone?.({
          turnId,
          mode: opts.mode,
          messageId: persisted?.id ?? null,
          recallCount,
          aborted,
          silent: false,
          rolledOver,
          contextUsage: this.getContextUsage(),
        });
      }

      return {
        turnId,
        sessionId: turnSessionId,
        message: persisted,
        text: finalVisibleText,
        thinking: fullThinking,
        recallCount,
        aborted,
        silent: false,
        rolledOver,
        touchedMemoryPaths: touched,
        error: lastError,
        ...(errorCheckpoint ? { checkpoint: errorCheckpoint } : {}),
      };
    } catch (err) {
      const errorCheckpoint = buildCheckpoint();
      const message = err instanceof Error ? err.message || "生成过程中发生未预期异常" : "生成过程中发生未预期异常";
      lastError = { code: "PROVIDER_ERROR", message, retryable: true };
      opts.callbacks?.onTurnError?.({ turnId, ...lastError });
      return {
        turnId,
        sessionId: turnSessionId,
        message: null,
        text: visibleFullText,
        thinking: fullThinking,
        recallCount,
        aborted,
        silent: false,
        rolledOver,
        touchedMemoryPaths: Array.from(toolCtx.touchedMemoryPaths),
        error: lastError,
        checkpoint: errorCheckpoint,
      };
    } finally {
      if (this.activeTurn?.turnId === turnId) {
        this.activeTurn = null;
        this.activeTurnSnapshotProvider = null;
      }
    }
  }
}
