import fs from "node:fs/promises";
import { DEFAULT_LLM_IMAGE_HARD_BYTES } from "../../core/image_compress.ts";
import { ulid } from "../../core/ulid.ts";
import { normalizeAudioMimeType } from "../../llm/client.ts";
import {
  executeModalityRoute,
  synthesizeLegacyCapabilities,
} from "../../llm/modality_router.ts";
import type {
  ToolRegistry,
  ToolResult,
  ToolResultAudio,
  ToolResultImage,
} from "../../tools/registry.ts";
import {
  detectImageMimeStrict,
  isCinemaSoloSession,
  type CinemaCharacterProposal,
  type CinemaCharacterProposalKind,
  type CinemaPluginHost,
} from "./types_and_helpers.ts";

/** 注册观影专属 Tier 2 工具（绝不进入 Tier 1 tools[]，零破坏 Prompt Cache） */
export function registerCinemaTools(host: CinemaPluginHost, registry: ToolRegistry): void {
    const ensureBridgeReady = (): { ok: true } | { ok: false; output: string } => {
      if (!host.hasBridgeConfigured()) {
        return { ok: false, output: "当前平台暂不支持内置伴看采集引擎（仅 macOS）。" };
      }
      return { ok: true };
    };
    const ensureCoWatchMode = (): { ok: true } | { ok: false; output: string } => {
      if (isCinemaSoloSession(host.getActiveSession())) {
        return { ok: false, output: "当前处于独看记录模式，暂不提供伴看交互工具。" };
      }
      return { ok: true };
    };

    registry.register({
      name: "cinema.status",
      tier: 2,
      security: "auto",
      description: "查看当前观影伴看会话、播放进度、剧名与本地采集服务状态",
      tags: ["cinema", "cowatch", "video", "观影", "伴看", "进度"],
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx): Promise<ToolResult> => {
        if (isCinemaSoloSession(host.getActiveSession())) {
          return {
            ok: true,
            output: JSON.stringify(
              {
                activeSession: null,
                bridge: { configured: host.hasBridgeConfigured(), reachable: false },
              },
              null,
              2,
            ),
          };
        }
        const active = host.getActiveCoWatchSession();
        const bridge = await host.probeBridgeStatus(ctx.signal);
        return {
          ok: true,
          output: JSON.stringify(
            {
              activeSession: active,
              bridge,
            },
            null,
            2,
          ),
        };
      },
    });

    registry.register({
      name: "cinema.save_character",
      tier: 2,
      security: "auto",
      description:
        "登记或更新当前剧集的角色档案，支持传入 panel_progress 或 from_panel（1~18）自动从分镜图抠取人脸定妆照防脸盲",
      tags: ["cinema", "cowatch", "character", "角色", "定妆照", "防脸盲"],
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "角色标准名" },
          aliases: { type: "string", description: "别名或称呼" },
          visual_traits: { type: "string", description: "五官/发型/固定外貌特征" },
          current_outfit: { type: "string", description: "当前剧情阶段的装扮" },
          speech_relations: { type: "string", description: "人物关系与说话特征" },
          from_panel: { type: "integer", description: "从本轮分镜图第 1~18 格自动抠取人脸定妆照（0 不抠图）" },
          panel_progress: { type: "string", description: "优先于 from_panel：目标分镜时间角标（如 12:03）" },
          face_strategy: {
            type: "string",
            enum: ["largest", "left", "right", "center"],
            description: "画面多人时选择哪张脸",
          },
          drama: { type: "string", description: "可选：指定剧名，默认当前剧集" },
        },
        required: ["name"],
      },
      execute: async (args, ctx): Promise<ToolResult> => {
        const modeCheck = ensureCoWatchMode();
        if (!modeCheck.ok) return modeCheck;
        const ready = ensureBridgeReady();
        if (!ready.ok) return ready;
        const name = typeof args.name === "string" ? args.name.trim() : "";
        if (!name) return { ok: false, output: "cinema.save_character 缺少必填参数 name" };
        const aliases = typeof args.aliases === "string" ? args.aliases.trim() : "";
        const visualTraits = typeof args.visual_traits === "string" ? args.visual_traits.trim() : "";
        const currentOutfit = typeof args.current_outfit === "string" ? args.current_outfit.trim() : "";
        const speechRelations = typeof args.speech_relations === "string" ? args.speech_relations.trim() : "";
        const fromPanel =
          typeof args.from_panel === "number" && Number.isFinite(args.from_panel)
            ? Math.floor(args.from_panel)
            : 0;
        const panelProgress = typeof args.panel_progress === "string" ? args.panel_progress.trim() : "";
        const faceStrategy = typeof args.face_strategy === "string" ? args.face_strategy.trim() || "largest" : "largest";
        const dramaArg = typeof args.drama === "string" ? args.drama.trim() : "";
        const wantsCrop = fromPanel > 0 || panelProgress.length > 0;
        const hasTextUpdate = Boolean(aliases || visualTraits || currentOutfit || speechRelations);
        if (!wantsCrop && !hasTextUpdate) {
          return {
            ok: false,
            output: "未提供任何角色特征或抠图来源（from_panel=0 且描述字段全空），已拒绝。",
          };
        }

        const listed = await host.listCharacters(dramaArg, ctx.signal);
        if (!listed.bridgeOk) {
          if (listed.status === 404) {
            return {
              ok: false,
              output: "当前进程内伴看引擎不支持角色表接口（/api/characters）。",
            };
          }
          return {
            ok: false,
            output: `查询当前角色表失败，暂不提交变更：${listed.error || "本地采集服务不可达"}`,
          };
        }
        const targetDrama = listed.drama || host.resolveCurrentDramaName(dramaArg);
        if (!targetDrama) {
          return {
            ok: false,
            output: "暂未检测到视频窗口或剧名，请先打开视频窗口或显式传入 drama 参数。",
          };
        }
        const existing = listed.characters.find((c) => c.name === name);

        const applyExistingTextOnly = async (cropError?: string): Promise<ToolResult> => {
          const res = await host.bridgeJson<Record<string, unknown>>(
            "GET",
            "/save_character",
            {
              name,
              aliases,
              visual_traits: visualTraits,
              current_outfit: currentOutfit,
              speech_relations: speechRelations,
              from_panel: "0",
              panel_progress: "",
              face_strategy: faceStrategy,
              drama: targetDrama,
            },
            ctx.signal,
          );
          if (!res.ok) return { ok: false, output: `更新角色备注失败：${res.error}` };
          return {
            ok: res.data.ok !== false,
            output: JSON.stringify(
              {
                ...res.data,
                direct_applied: true,
                ...(cropError
                  ? {
                      crop_failed: true,
                      crop_error: cropError,
                      message: `未能从画面抠出可用人脸（${cropError}），已直接更新「${name}」的文字备注；如需更换剧照可换一格重试。`,
                    }
                  : {}),
              },
              null,
              2,
            ),
          };
        };

        // 已有角色仅更新文字备注（不新建、不改名、不抠新剧照）→ 直接放行生效
        if (existing && !wantsCrop) {
          return applyExistingTextOnly();
        }

        // 新建角色或抠取/更换剧照 → 走预抠图 + 待确认提案队列，绝不直接覆盖正式角色表
        let previewId: string | undefined;
        let previewMediaHash: string | undefined;
        let sourceProgress: string | undefined = panelProgress || undefined;
        let cropFallbackNote: string | undefined;
        if (wantsCrop) {
          const cropRes = await host.bridgeJson<{
            ok?: boolean;
            error?: string;
            preview_id?: string;
            preview_path?: string;
            preview_url?: string;
            source_progress?: string;
            drama?: string;
          }>("POST", "/api/characters/preview_crop", undefined, ctx.signal, undefined, {
            from_panel: fromPanel,
            panel_progress: panelProgress,
            face_strategy: faceStrategy,
            drama: targetDrama,
          });
          if (!cropRes.ok) {
            if (cropRes.status === 404) {
              return {
                ok: false,
                output: "当前进程内伴看引擎不支持人脸预抠图确认接口（/api/characters/preview_crop）。",
              };
            }
            return { ok: false, output: `预抠角色人脸失败：${cropRes.error}` };
          }
          if (cropRes.data.ok === false || !cropRes.data.preview_id) {
            const errMsg = cropRes.data.error || "未能从画面抠出可用人脸";
            if (!hasTextUpdate) {
              return { ok: false, output: errMsg };
            }
            if (existing) {
              // 已有角色抠图失败但携带了文字备注更新：不生成无图 update_still 提案，直接落盘文字备注并如实告知
              return applyExistingTextOnly(errMsg);
            }
            // 新建角色暂未抠出人脸但带文字特征：允许进入纯文字待确认提案，并如实提示无图
            cropFallbackNote = errMsg;
          } else {
            previewId = cropRes.data.preview_id;
            if (cropRes.data.source_progress) {
              sourceProgress = cropRes.data.source_progress;
            }
            const fetchedPreview = await host.fetchBridgeImage(
              `/api/preview_avatar?id=${encodeURIComponent(previewId)}`,
              cropRes.data.preview_path,
              ctx.signal,
            );
            if (fetchedPreview && host.deps.media) {
              try {
                const saved = await host.deps.media.save({
                  bytes: fetchedPreview.bytes,
                  mimeType: fetchedPreview.image.mimeType,
                  origin: "cinema_frame",
                  nowMs: host.deps.clock.now(),
                  activitySessionId: host.getActiveCoWatchSession()?.id,
                  pinned: false,
                });
                previewMediaHash = saved.hash;
              } catch {
                // 媒体仓暂存失败时回退向 cowatch 实时代理
              }
            }
          }
        }

        const nowMs = host.deps.clock.now();
        const proposalId = ulid(nowMs);
        const kind: CinemaCharacterProposalKind = existing ? "update_still" : "create";
        const proposal: CinemaCharacterProposal = {
          id: proposalId,
          kind,
          drama: targetDrama,
          name,
          aliases: aliases || existing?.aliases || "",
          visualTraits: visualTraits || existing?.visualTraits || "",
          currentOutfit: currentOutfit || existing?.currentOutfit || "",
          speechRelations: speechRelations || existing?.speechRelations || "",
          ...(previewId ? { previewId } : {}),
          ...(previewMediaHash ? { previewMediaHash } : {}),
          ...(previewId || previewMediaHash
            ? { previewUrl: `/api/v1/activities/cinema/proposals/${proposalId}/preview` }
            : {}),
          hasExistingAvatar: Boolean(existing?.hasAvatar),
          ...(existing?.avatarUrl ? { existingAvatarUrl: existing.avatarUrl } : {}),
          ...(sourceProgress ? { sourceProgress } : {}),
          ...(fromPanel > 0 ? { fromPanel } : {}),
          ...(wantsCrop ? { faceStrategy } : {}),
          createdAt: nowMs,
        };
        const proposalCard = await host.enqueueCharacterProposal(
          proposal,
          (p) => p.drama === targetDrama && p.name === name && p.kind === kind,
        );
        if (!ctx.cinemaProposals) ctx.cinemaProposals = [];
        const existingCardIdx = ctx.cinemaProposals.findIndex((c) => c.id === proposalCard.id);
        if (existingCardIdx >= 0) ctx.cinemaProposals[existingCardIdx] = proposalCard;
        else ctx.cinemaProposals.push(proposalCard);
        ctx.onCinemaProposalCard?.({ ...proposalCard });

        const hasPreviewAvatar = Boolean(previewId || previewMediaHash);
        const msg =
          kind === "update_still"
            ? `已为「${name}」生成剧照人脸预览并发送给对方确认（不中断对话），对方点确认或编辑后将正式更新角色表。`
            : cropFallbackNote
              ? `未能从画面抠出可用人脸（${cropFallbackNote}），已提交文字版新角色「${name}」给对方确认（不中断对话），对方点确认或编辑后将正式写入角色表。`
              : `已提交新角色「${name}」的预览给对方确认（不中断对话），对方点确认或编辑改名后将正式写入角色表。`;

        return {
          ok: true,
          output: JSON.stringify(
            {
              ok: true,
              pending_confirmation: true,
              proposal_id: proposalId,
              kind,
              name,
              has_preview_avatar: hasPreviewAvatar,
              ...(cropFallbackNote ? { crop_failed: true, crop_error: cropFallbackNote } : {}),
              message: msg,
            },
            null,
            2,
          ),
        };
      },
    });

    registry.register({
      name: "cinema.rename_character",
      tier: 2,
      security: "auto",
      description: "将前期用外观特征暂代的角色称呼提交给对方确认归并为真实姓名，确认后迁移定妆照与保留旧别名",
      tags: ["cinema", "cowatch", "character", "重命名", "角色"],
      parameters: {
        type: "object",
        properties: {
          old_name: { type: "string", description: "旧称呼" },
          new_name: { type: "string", description: "新真名" },
          drama: { type: "string", description: "可选：指定剧名" },
        },
        required: ["old_name", "new_name"],
      },
      execute: async (args, ctx): Promise<ToolResult> => {
        const modeCheck = ensureCoWatchMode();
        if (!modeCheck.ok) return modeCheck;
        const ready = ensureBridgeReady();
        if (!ready.ok) return ready;
        const oldName = typeof args.old_name === "string" ? args.old_name.trim() : "";
        const newName = typeof args.new_name === "string" ? args.new_name.trim() : "";
        if (!oldName || !newName) {
          return { ok: false, output: "cinema.rename_character 需要同时提供 old_name 和 new_name" };
        }
        if (oldName === newName) {
          return { ok: false, output: "原角色名与新角色名相同" };
        }
        const dramaArg = typeof args.drama === "string" ? args.drama.trim() : "";
        const listed = await host.listCharacters(dramaArg, ctx.signal);
        if (!listed.bridgeOk) {
          if (listed.status === 404) {
            return {
              ok: false,
              output: "当前进程内伴看引擎不支持角色表接口（/api/characters）。",
            };
          }
          return {
            ok: false,
            output: `查询当前角色表失败，暂不提交改名：${listed.error || "本地采集服务不可达"}`,
          };
        }
        const targetDrama = listed.drama || host.resolveCurrentDramaName(dramaArg);
        if (!targetDrama) {
          return {
            ok: false,
            output: "暂未检测到视频窗口或剧名，请先打开视频窗口或显式传入 drama 参数。",
          };
        }
        const existingOld = listed.characters.find((c) => c.name === oldName);
        if (!existingOld) {
          return { ok: false, output: `当前剧集《${targetDrama}》中未找到原角色「${oldName}」` };
        }

        const nowMs = host.deps.clock.now();
        const proposalId = ulid(nowMs);
        const proposal: CinemaCharacterProposal = {
          id: proposalId,
          kind: "rename",
          drama: targetDrama,
          oldName,
          name: newName,
          aliases: existingOld.aliases,
          visualTraits: existingOld.visualTraits,
          currentOutfit: existingOld.currentOutfit,
          speechRelations: existingOld.speechRelations,
          hasExistingAvatar: existingOld.hasAvatar,
          ...(existingOld.avatarUrl ? { existingAvatarUrl: existingOld.avatarUrl } : {}),
          ...(existingOld.hasAvatar
            ? { previewUrl: `/api/v1/activities/cinema/proposals/${proposalId}/preview` }
            : {}),
          createdAt: nowMs,
        };
        const proposalCard = await host.enqueueCharacterProposal(
          proposal,
          (p) => p.drama === targetDrama && p.kind === "rename" && p.oldName === oldName,
        );
        if (!ctx.cinemaProposals) ctx.cinemaProposals = [];
        const existingCardIdx = ctx.cinemaProposals.findIndex((c) => c.id === proposalCard.id);
        if (existingCardIdx >= 0) ctx.cinemaProposals[existingCardIdx] = proposalCard;
        else ctx.cinemaProposals.push(proposalCard);
        ctx.onCinemaProposalCard?.({ ...proposalCard });

        return {
          ok: true,
          output: JSON.stringify(
            {
              ok: true,
              pending_confirmation: true,
              proposal_id: proposalId,
              kind: "rename",
              old_name: oldName,
              new_name: newName,
              message: `已提交角色改名提案（「${oldName}」→「${newName}」）给对方确认，确认后将正式归并并迁移定妆照。`,
            },
            null,
            2,
          ),
        };
      },
    });

    registry.register({
      name: "cinema.get_frame_at",
      tier: 2,
      security: "auto",
      description:
        "按播放进度（如 \"12:03\"）或相对秒数（seconds_ago=30）回看本地环形缓存的历史关键帧，并以当轮临时图片返回；开启伴看音频回溯时，传入 include_audio=true 还可同时截取最近 60 秒内存缓存中的对应剧声片段（5~30 秒）亲耳聆听。",
      tags: ["cinema", "cowatch", "frame", "audio", "回看", "历史帧", "画面", "听声音", "剧声", "台词", "bgm"],
      parameters: {
        type: "object",
        properties: {
          progress: { type: "string", description: "目标播放进度时间，如 12:03" },
          seconds_ago: { type: "integer", description: "回看多少秒之前的画面/声音，如 15 或 30" },
          count: { type: "integer", description: "最多返回几张合成图（1~4，默认 4）" },
          include_audio: {
            type: "boolean",
            description: "是否同步回溯对应时刻附近的一段伴看原声（仅保留最近 60 秒内存缓存，默认 false）",
          },
          audio_duration_sec: {
            type: "integer",
            description: "当 include_audio=true 时要截取的伴看音频秒数（5~30，默认 15）",
          },
          drama: { type: "string", description: "可选：指定剧名" },
        },
      },
      execute: async (args, ctx): Promise<ToolResult> => {
        const modeCheck = ensureCoWatchMode();
        if (!modeCheck.ok) return modeCheck;
        const ready = ensureBridgeReady();
        if (!ready.ok) return ready;
        const progress = typeof args.progress === "string" ? args.progress.trim() : "";
        const secondsAgo =
          typeof args.seconds_ago === "number" && Number.isFinite(args.seconds_ago)
            ? Math.max(0, Math.floor(args.seconds_ago))
            : 0;
        const count =
          typeof args.count === "number" && Number.isFinite(args.count)
            ? Math.max(1, Math.min(4, Math.floor(args.count)))
            : 4;
        const includeAudio = args.include_audio === true;
        const audioDurationSec =
          typeof args.audio_duration_sec === "number" && Number.isFinite(args.audio_duration_sec)
            ? Math.max(5, Math.min(30, Math.round(args.audio_duration_sec)))
            : 15;
        const res = await host.bridgeJson<{
          ok?: boolean;
          summary?: string;
          error?: string;
          image_path?: string;
          image_base64?: string;
          image_mime?: string;
          matched_seconds_ago?: number;
        }>(
          "GET",
          "/frame_at",
          {
            progress,
            seconds_ago: String(secondsAgo),
            count: String(count),
            drama: typeof args.drama === "string" ? args.drama : "",
          },
          ctx.signal,
          Math.max(host.getCinemaConfig().timeoutMs, 8000),
        );
        if (!res.ok) return { ok: false, output: `回看历史帧失败：${res.error}` };
        if (!res.data || res.data.ok === false) {
          return { ok: false, output: res.data?.error || "未找到可回看的历史关键帧" };
        }

        const images: ToolResultImage[] = [];
        let frameBytes: Uint8Array | undefined;
        let frameMime: string | undefined;
        if (typeof res.data.image_base64 === "string" && res.data.image_base64.trim()) {
          const cleanB64 = res.data.image_base64
            .trim()
            .replace(/^data:[^;,]+;base64,/i, "")
            .replace(/\s+/g, "");
          const decoded = new Uint8Array(Buffer.from(cleanB64, "base64"));
          const strictMime = detectImageMimeStrict(decoded);
          if (
            strictMime &&
            decoded.byteLength > 0 &&
            decoded.byteLength <= DEFAULT_LLM_IMAGE_HARD_BYTES
          ) {
            images.push({
              type: "image",
              data: cleanB64,
              mimeType: strictMime,
            });
            frameBytes = decoded;
            frameMime = strictMime;
          }
        } else if (
          host.allowLocalFileFallback &&
          host.hasBridgeConfigured() &&
          typeof res.data.image_path === "string" &&
          res.data.image_path.trim()
        ) {
          try {
            const buf = new Uint8Array(await fs.readFile(res.data.image_path.trim()));
            const strictMime = detectImageMimeStrict(buf);
            if (strictMime && buf.byteLength > 0 && buf.byteLength <= DEFAULT_LLM_IMAGE_HARD_BYTES) {
              images.push({
                type: "image",
                data: Buffer.from(buf).toString("base64"),
                mimeType: strictMime,
              });
              frameBytes = buf;
              frameMime = strictMime;
            }
          } catch {
            // 文件不可读时仍返回文字摘要
          }
        }

        let previewImageUrl: string | undefined;
        if (frameBytes && frameMime && host.deps.media) {
          try {
            const saved = await host.deps.media.save({
              bytes: frameBytes,
              mimeType: frameMime,
              origin: "cinema_frame",
              nowMs: host.deps.clock.now(),
              activitySessionId: host.getActiveCoWatchSession()?.id,
              pinned: false,
            });
            previewImageUrl = saved.url;
          } catch {
            // 媒体仓存图失败不阻断回看主链路
          }
        }

        const outputParts: string[] = [
          res.data.summary || "已找到对应时刻的历史关键帧（图片仅本轮可见）。",
        ];
        const audios: ToolResultAudio[] = [];
        let previewAudioUrl: string | undefined;
        let previewDurationSec: number | undefined;

        if (includeAudio) {
          if (!host.getCinemaConfig().audioRewindEnabled) {
            outputParts.push("（伴看音频回溯当前已在设置中关闭，本次仅返回历史画面。）");
          } else {
            const targetAudioAgo =
              typeof res.data.matched_seconds_ago === "number" &&
              Number.isFinite(res.data.matched_seconds_ago) &&
              res.data.matched_seconds_ago >= 0
                ? res.data.matched_seconds_ago
                : secondsAgo;
            const clip = await host.fetchBridgeAudioClip({
              secondsAgo: targetAudioAgo,
              durationSec: audioDurationSec,
              signal: ctx.signal,
            });
            if (!clip.ok) {
              outputParts.push(
                clip.outOfRange
                  ? `（伴看音频缓存仅保留最近 60 秒，该时刻已超出音频缓存范围，仅提供历史画面。）`
                  : `（未能获取伴看回溯音频：${clip.error}，本次仅返回历史画面。）`,
              );
            } else if (!clip.hasAudio || clip.bytes.byteLength === 0) {
              outputParts.push("（对应时刻的伴看音频缓存没有检测到明显声音，可能处于静音或暂停。）");
            } else {
              const normMime = normalizeAudioMimeType(clip.mimeType);
              const actualSec = Math.max(1, Math.round(clip.durationSec || audioDurationSec));
              let savedRef = "";
              if (host.deps.media) {
                try {
                  const savedAudio = await host.deps.media.save({
                    bytes: clip.bytes,
                    mimeType: normMime,
                    origin: "system_audio",
                    nowMs: host.deps.clock.now(),
                    activitySessionId: host.getActiveCoWatchSession()?.id,
                  });
                  previewAudioUrl = savedAudio.url;
                  previewDurationSec = actualSec;
                  savedRef = `[音频引用: media:${savedAudio.hash}]`;
                } catch {
                  // 媒体落盘失败不阻断本轮听觉
                }
              }
              const base64 = Buffer.from(clip.bytes).toString("base64");
              const chatCaps =
                host.deps.getChatCapabilities?.() ??
                synthesizeLegacyCapabilities({
                  supportsImage: true,
                  supportsAudio: Boolean(host.deps.supportsAudioInput?.()),
                  supportsVideo: false,
                });
              const digestClient = host.deps.mediaDigestClient ?? host.deps.audioDigestClient;
              const canLegacyAudioDigest = Boolean(
                digestClient && (digestClient.canSummarize ? digestClient.canSummarize() : true),
              );
              const syncProxyCaps =
                host.deps.getSyncProxyCapabilities?.("audio") ??
                (host.deps.mediaDigestClient
                  ? host.deps.mediaDigestClient.getCapabilities("audio", "foreground")
                  : canLegacyAudioDigest
                    ? synthesizeLegacyCapabilities({ supportsAudio: true })
                    : null);
              const audioRes = await executeModalityRoute(
                {
                  modality: "audio",
                  mimeType: normMime,
                  bytes: clip.bytes,
                  base64,
                  durationSec: actualSec,
                  audioSource: "system_audio",
                  audioMode: "clip",
                },
                {
                  chatCapabilities: chatCaps,
                  syncProxyCapabilities: syncProxyCaps,
                  summaryHandlers: digestClient
                    ? {
                        summarizeAudio: (req) => digestClient.summarizeAudio(req),
                      }
                    : undefined,
                  promptsDir: host.deps.promptsDir,
                  signal: ctx.signal,
                },
              );
              if (audioRes.mode === "direct" && audioRes.audios.length > 0) {
                audios.push(...audioRes.audios);
                outputParts.push(
                  `已同步回溯对应时刻附近约 ${actualSec} 秒伴看原声（仅本轮附带供亲耳聆听，下轮自动回收）。${savedRef ? `\n${savedRef}` : ""}`,
                );
              } else if (audioRes.mode === "sync_digest" && audioRes.digestText) {
                outputParts.push(
                  `已回溯约 ${actualSec} 秒伴看音频（当前主模型不支持直听原声，以下为听觉理解通道整理）：\n${audioRes.digestText}${savedRef ? `\n${savedRef}` : ""}`,
                );
              } else {
                outputParts.push(
                  `已回溯约 ${actualSec} 秒伴看音频${savedRef ? ` ${savedRef}` : ""}，但当前主模型与摘要槽位均未启用音频输入，暂无法解析声音内容。`,
                );
              }
            }
          }
        }

        const hasAttachedAudio = Boolean(previewAudioUrl || audios.length > 0);
        const previewLabel = hasAttachedAudio
          ? progress
            ? `回看 ${progress} 画面与剧声`
            : secondsAgo > 0
              ? `回看 ${secondsAgo} 秒前画面与剧声`
              : "回看了刚才的画面与剧声"
          : progress
            ? `回看 ${progress} 画面`
            : secondsAgo > 0
              ? `回看 ${secondsAgo} 秒前画面`
              : "回看了刚才的画面";

        return {
          ok: true,
          output: outputParts.join("\n"),
          ...(images.length > 0 ? { images } : {}),
          ...(audios.length > 0 ? { audios } : {}),
          ...(previewImageUrl ? { previewImageUrl } : {}),
          ...(previewAudioUrl ? { previewAudioUrl } : {}),
          ...(previewDurationSec ? { previewDurationSec } : {}),
          previewLabel,
        };
      },
    });

    registry.register({
      name: "cinema.switch_window",
      tier: 2,
      security: "auto",
      description: "列出屏幕可伴看视频窗口，或切换锁定指定 window_id（传 0 恢复自动识别）",
      tags: ["cinema", "cowatch", "window", "窗口", "播放器"],
      parameters: {
        type: "object",
        properties: {
          window_id: {
            type: "integer",
            description: "省略则列出所有窗口；传 0 恢复自动探测；传具体 ID 锁定该窗口",
          },
        },
      },
      execute: async (args, ctx): Promise<ToolResult> => {
        const modeCheck = ensureCoWatchMode();
        if (!modeCheck.ok) return modeCheck;
        const ready = ensureBridgeReady();
        if (!ready.ok) return ready;
        if (args.window_id === undefined || args.window_id === null) {
          const wins = await host.listBridgeWindows(ctx.signal);
          return { ok: true, output: JSON.stringify({ windows: wins }, null, 2) };
        }
        const wid = Number(args.window_id);
        if (!Number.isFinite(wid)) {
          return { ok: false, output: "window_id 必须为整数" };
        }
        const switched = await host.selectBridgeWindow(wid, ctx.signal);
        return {
          ok: switched.ok,
          output: switched.ok
            ? JSON.stringify(switched.data ?? { ok: true }, null, 2)
            : switched.error || "切换窗口失败",
        };
      },
    });

    registry.register({
      name: "cinema.set_mode",
      tier: 2,
      security: "auto",
      description: "切换伴看内容识别模式：auto（自动）/ drama（影视剧）/ variety（综艺）",
      tags: ["cinema", "cowatch", "mode", "影视", "综艺"],
      parameters: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["auto", "drama", "variety"] },
        },
        required: ["mode"],
      },
      execute: async (args, ctx): Promise<ToolResult> => {
        const modeCheck = ensureCoWatchMode();
        if (!modeCheck.ok) return modeCheck;
        const ready = ensureBridgeReady();
        if (!ready.ok) return ready;
        const mode = args.mode;
        if (mode !== "auto" && mode !== "drama" && mode !== "variety") {
          return { ok: false, output: "mode 须为 auto / drama / variety" };
        }
        const res = await host.setBridgeMode(mode, ctx.signal);
        return {
          ok: res.ok,
          output: res.ok ? JSON.stringify(res.data ?? { ok: true }, null, 2) : res.error || "切换模式失败",
        };
      },
    });
}
