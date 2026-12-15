/**
 * 音频摘要客户端接口契约（实际运行时实现已按 Spec 11 §5.1 统一收口至 `media_digest.ts` + `media_wire.ts`，
 * 不再维护手写 Google / OpenAI HTTP 摘要客户端与 Vertex ADC 特判）。
 */

export const DEFAULT_AUDIO_DIGEST_TIMEOUT_MS = 20_000;
export const FULL_SONG_AUDIO_DIGEST_TIMEOUT_MS = 60_000;
export const MAX_AUDIO_DIGEST_CHARS = 360;
export const MAX_FULL_SONG_AUDIO_DIGEST_CHARS = 750;

export interface AudioDigestRequest {
  audioBase64: string;
  mimeType: string;
  durationSec: number;
  source?: "mic" | "system_audio" | "music_track";
  /** "clip" 为短片段默认模式，"music_full" 为整首音乐模式（更长超时与更细段落描述） */
  mode?: "clip" | "music_full";
  /** 可选曲目标签（如「歌手 - 《歌名》」）供整首听歌摘要参考 */
  trackLabel?: string;
  /** 可选覆盖输出字数上限 */
  maxChars?: number;
  /** 可选覆盖单次调用超时（毫秒） */
  timeoutMs?: number;
  userText?: string;
  signal?: AbortSignal;
}

export interface AudioDigestClient {
  /** 当前槽位配置是否具备音频理解能力（缺省视为 true，便于单测注入自定义实现） */
  canSummarize?(): boolean;
  summarizeAudio(req: AudioDigestRequest): Promise<string | null>;
}
