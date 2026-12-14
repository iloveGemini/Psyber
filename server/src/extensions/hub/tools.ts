import type { ToolRegistry } from "../../tools/registry.ts";
import type { HubService } from "./service.ts";
import {
  getHubStatusLabel,
  HUB_MUSIC_TYPES,
  HUB_NOTE_TYPES,
  HUB_PARTICIPANT_STATUSES,
  HUB_STANCES,
  isValidHubMusicType,
  isValidNoteType,
  isValidParticipantStatus,
  isValidStance,
  type HubActor,
  type HubItemKind,
  type HubMusicType,
} from "./types.ts";

const STANCE_LABEL: Record<string, string> = {
  loved: "很喜欢",
  liked: "不错",
  mixed: "复杂",
  meh: "一般",
};

const MUSIC_TYPE_LABEL: Record<HubMusicType, string> = {
  track: "单曲",
  album: "专辑",
  playlist: "歌单",
};

function formatParticipantLine(
  label: string,
  kind: HubItemKind,
  p: ReturnType<HubService["getParticipant"]>,
): string {
  if (!p) return `- ${label}：未标记`;
  const parts = [getHubStatusLabel(kind, p.status)];
  if (p.progressLabel) parts.push(p.progressLabel);
  if (p.stance) parts.push(STANCE_LABEL[p.stance] ?? p.stance);
  if (p.impression) parts.push(`「${p.impression}」`);
  return `- ${label}：${parts.join(" · ")}`;
}

/**
 * 注册架子 Tier 3 工具（全部按需搜索加载，不碰 Tier 1 Static Prefix）：
 * - hub.list / hub.get：查架子与详情（覆盖影视 + 音乐，底层预留 book；影视按自己进度防剧透）
 * - hub.update_progress / hub.add_note：仅允许写 actor='resident'
 * - hub.open_note：显式拆阅对方一条剧透折叠批注并记录回执
 * - hub.upsert_music：把网易云单曲/专辑/歌单收上架子，或新建/往双人主题歌单添歌
 */
export function registerHubTools(registry: ToolRegistry, hub: HubService): void {
  if (!hub.isEnabled()) return;

  const ensureHubEnabled = async () =>
    hub.isEnabled() ? ({ ok: true } as const) : ({ ok: false, reason: "架子功能已在设置中关闭" } as const);

  registry.register({
    name: "hub.list",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "查看双方共享的架子列表（影视与音乐），可按品类（all/screen/music）、状态（want/doing/done/paused/dropped）、参与者（user/resident）或关键词筛选。",
    tags: ["hub", "shelf", "movie", "tv", "screen", "music", "song", "album", "playlist", "架子", "影视", "音乐", "歌单", "常听", "看过的"],
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["all", "screen", "music"],
          description: "筛选品类：all（全部，默认）、screen（影视）、music（音乐）",
        },
        status: {
          type: "string",
          enum: [...HUB_PARTICIPANT_STATUSES],
          description: "按状态筛选（影视：想看/在看/看过；音乐：想听/常听/听过）",
        },
        actor: {
          type: "string",
          enum: ["user", "resident"],
          description: "筛选谁的记录（可选）",
        },
        query: { type: "string", description: "标题、歌手、主创或标签关键词（可选）" },
        limit: { type: "integer", description: "返回条数（1..50，默认 20）" },
      },
    },
    execute: async (args) => {
      const rawKind = typeof args.kind === "string" ? args.kind.trim().toLowerCase() : "all";
      const kind: HubItemKind | "all" =
        rawKind === "screen" || rawKind === "music" || rawKind === "all" ? rawKind : "all";
      const status = isValidParticipantStatus(args.status) ? args.status : undefined;
      const actor: HubActor | undefined =
        args.actor === "user" || args.actor === "resident" ? args.actor : undefined;
      const query = typeof args.query === "string" ? args.query.trim() : undefined;
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(50, Math.floor(args.limit)))
          : 20;

      const items = hub.listItems({ kind, status, actor, query, limit });
      if (items.length === 0) {
        return { ok: true, output: "架子上目前没有符合条件的作品。" };
      }

      const lines = items.map((s, idx) => {
        const it = s.item;
        const yr = it.year ? `（${it.year}）` : "";
        const kindTag =
          it.kind === "music"
            ? `[音乐·${it.meta.isCustomPlaylist ? "主题歌单" : MUSIC_TYPE_LABEL[(it.meta.musicType as HubMusicType) ?? "track"] ?? "单曲"}]`
            : "[影视]";
        const creatorPart = it.kind === "music" && it.creator ? ` - ${it.creator}` : "";
        const u = s.participants.user
          ? `对方:${getHubStatusLabel(it.kind, s.participants.user.status)}${s.participants.user.progressLabel ? ` ${s.participants.user.progressLabel}` : ""}`
          : "对方:未标";
        const r = s.participants.resident
          ? `自己:${getHubStatusLabel(it.kind, s.participants.resident.status)}${s.participants.resident.progressLabel ? ` ${s.participants.resident.progressLabel}` : ""}`
          : "自己:未标";
        const extraCount =
          it.kind === "music"
            ? it.meta.tracks && it.meta.tracks.length > 0
              ? ` · ${it.meta.tracks.length} 首`
              : ""
            : ` · 剧情 ${s.plotCount}`;
        return `${idx + 1}. ${kindTag} [${it.id}] 《${it.title}》${creatorPart}${yr} | ${u} / ${r} | 批注 ${s.noteCount}${extraCount}`;
      });
      return {
        ok: true,
        output: `架子列表（共 ${items.length} 项）：\n${lines.join("\n")}\n\n可用 hub.get(item_id="...") 查看详情、曲目表与批注。`,
      };
    },
  });

  registry.register({
    name: "hub.get",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "查看架子上某部影视或音乐作品的客观资料、双方状态与感想，以及批注/歌词摘录/曲目表（影视超出你进度的剧透内容会自动折叠隐藏正文）。",
    tags: ["hub", "shelf", "detail", "spoiler", "music", "架子", "作品详情", "剧情", "曲目", "批注"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "作品 ID（来自 hub.list）" },
      },
      required: ["item_id"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      if (!itemId) return { ok: false, output: "请提供 item_id。" };
      try {
        const detail = hub.getItemDetail(itemId, "resident");
        const { item, participants, notes, plots } = detail;
        const lines: string[] = [];
        lines.push(`《${item.title}》${item.subtitle ? `（${item.subtitle}）` : ""}${item.year ? ` · ${item.year}` : ""}`);
        if (item.kind === "music") {
          const mType = item.meta.isCustomPlaylist
            ? "双人主题歌单"
            : MUSIC_TYPE_LABEL[(item.meta.musicType as HubMusicType) ?? "track"] ?? "单曲";
          lines.push(`形态：音乐 · ${mType}`);
          if (item.creator) lines.push(`歌手/创建者：${item.creator}`);
          if (item.meta.albumName) lines.push(`所属专辑：《${item.meta.albumName}》`);
          if (item.tags.length > 0) lines.push(`标签：${item.tags.join(" / ")}`);
          if (item.overview) lines.push(`简介：${item.overview}`);
        } else {
          if (item.creator) lines.push(`主创/导演：${item.creator}`);
          if (item.tags.length > 0) lines.push(`类型：${item.tags.join(" / ")}`);
          if (item.meta.cast && item.meta.cast.length > 0) {
            lines.push(`主演：${item.meta.cast.join("、")}`);
          }
          if (item.overview) lines.push(`简介：${item.overview}`);
        }

        lines.push("");
        lines.push("双方状态：");
        lines.push(formatParticipantLine("对方", item.kind, participants.user));
        lines.push(formatParticipantLine("自己", item.kind, participants.resident));

        if (item.kind === "music" && Array.isArray(item.meta.tracks) && item.meta.tracks.length > 0) {
          lines.push("");
          lines.push(`曲目表（共 ${item.meta.tracks.length} 首，展示前 ${Math.min(30, item.meta.tracks.length)} 首）：`);
          for (const [i, t] of item.meta.tracks.slice(0, 30).entries()) {
            const by = t.addedBy ? `（${t.addedBy === "resident" ? "自己" : "对方"}添加）` : "";
            lines.push(`${i + 1}. ${t.title} - ${t.artist} [${t.neteaseId}]${by}`);
          }
        }

        if (plots.length > 0) {
          lines.push("");
          lines.push("已归档分集剧情（来自伴看实录）：");
          for (const p of plots) {
            if (p.locked) {
              lines.push(`- [${p.anchorLabel}] （超出你当前进度，已自动防剧透折叠）`);
            } else {
              lines.push(`- [${p.anchorLabel}] ${p.body}`);
            }
          }
        }

        if (notes.length > 0) {
          lines.push("");
          lines.push(item.kind === "music" ? "双方乐评与歌词摘录：" : "双方批注与摘录：");
          for (const n of notes) {
            const who = n.actor === "resident" ? "自己" : "对方";
            const loc = n.anchorLabel ? ` @${n.anchorLabel}` : "";
            if (n.locked) {
              lines.push(
                `- [${n.id}] ${who}${loc} 留了一条批注（超出你当前进度，防剧透折叠中；如确定想提前看可调 hub.open_note(item_id="${item.id}", note_id="${n.id}")）`,
              );
            } else {
              const quote = n.quoteText ? `「${n.quoteText}」— ` : "";
              lines.push(`- [${n.id}] ${who}${loc}：${quote}${n.body}`);
            }
          }
        }

        return { ok: true, output: lines.join("\n") };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "读取作品详情失败" };
      }
    },
  });

  registry.register({
    name: "hub.update_progress",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "更新你自己（resident）在架子上某部影视或音乐作品的状态（影视：想看/在看/看过；音乐：想听/常听/听过）、进度、态度标签或一句话感想。只能修改自己的记录，不能改对方记录。",
    tags: ["hub", "shelf", "progress", "impression", "music", "架子", "更新进度", "写感想", "打标签"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "作品 ID" },
        status: {
          type: "string",
          enum: [...HUB_PARTICIPANT_STATUSES],
          description: "你的状态：want / doing / done / paused / dropped",
        },
        season: { type: "integer", description: "当前看到的季数（剧集可选）" },
        episode: { type: "integer", description: "当前看到的集数（剧集可选）" },
        position_sec: { type: "integer", description: "当前播放秒数（影视可选）" },
        progress_label: { type: "string", description: "人类可读进度，如 S1E03 23:40（可选）" },
        stance: {
          type: "string",
          enum: [...HUB_STANCES],
          description: "轻量定性态度：loved / liked / mixed / meh（可选）",
        },
        impression: { type: "string", description: "你的一句话总感想（可选）" },
      },
      required: ["item_id"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      if (!itemId) return { ok: false, output: "请提供 item_id。" };
      try {
        const item = hub.getItemById(itemId);
        const updated = hub.upsertParticipant(itemId, "resident", {
          ...(isValidParticipantStatus(args.status) ? { status: args.status } : {}),
          ...(typeof args.season === "number" ? { season: args.season } : {}),
          ...(typeof args.episode === "number" ? { episode: args.episode } : {}),
          ...(typeof args.position_sec === "number" ? { positionSec: args.position_sec } : {}),
          ...(typeof args.progress_label === "string" ? { progressLabel: args.progress_label } : {}),
          ...(isValidStance(args.stance) ? { stance: args.stance } : {}),
          ...(typeof args.impression === "string" ? { impression: args.impression } : {}),
        });
        const kind = item?.kind ?? "screen";
        hub.markResidentUpdate(itemId, "progress", { emit: false });
        return {
          ok: true,
          output: `已更新你的记录：${getHubStatusLabel(kind, updated.status)}${updated.progressLabel ? ` · ${updated.progressLabel}` : ""}${updated.stance ? ` · ${STANCE_LABEL[updated.stance]}` : ""}${updated.impression ? ` · 「${updated.impression}」` : ""}`,
        };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "更新进度失败" };
      }
    },
  });

  registry.register({
    name: "hub.add_note",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "为你自己（resident）在架子上某部影视或音乐作品添加一条第一人称心得批注、台词摘录或歌词摘录（影视默认附进度锚点并防剧透；音乐默认不防剧透）。",
    tags: ["hub", "shelf", "note", "excerpt", "lyrics", "架子", "写批注", "乐评", "歌词摘录", "台词摘录"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "作品 ID" },
        body: { type: "string", description: "你的批注、乐评或心得正文" },
        note_type: {
          type: "string",
          enum: [...HUB_NOTE_TYPES],
          description: "note（批注/心得，默认）或 excerpt（台词/歌词摘录）",
        },
        quote_text: { type: "string", description: "引用的原台词或原歌词（可选）" },
        season: { type: "integer", description: "锚点季数（影视可选）" },
        episode: { type: "integer", description: "锚点集数（影视可选）" },
        anchor_label: { type: "string", description: "锚点标签，如 第 3 集 / 副歌 / 第 4 首（可选）" },
        spoiler_guard: { type: "boolean", description: "是否对进度落后的对方折叠防剧透（影视有锚点默认 true；音乐默认 false）" },
      },
      required: ["item_id", "body"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      const body = typeof args.body === "string" ? args.body.trim() : "";
      if (!itemId || !body) return { ok: false, output: "请提供 item_id 和 body。" };
      try {
        const note = hub.addNote(itemId, "resident", {
          body,
          noteType: isValidNoteType(args.note_type) ? args.note_type : "note",
          ...(typeof args.quote_text === "string" ? { quoteText: args.quote_text } : {}),
          ...(typeof args.season === "number" ? { season: args.season } : {}),
          ...(typeof args.episode === "number" ? { episode: args.episode } : {}),
          ...(typeof args.anchor_label === "string" ? { anchorLabel: args.anchor_label } : {}),
          ...(typeof args.spoiler_guard === "boolean" ? { spoilerGuard: args.spoiler_guard } : {}),
        });
        hub.markResidentUpdate(itemId, "note", { emit: false });
        return {
          ok: true,
          output: `已记录批注 [${note.id}]${note.anchorLabel ? `（位置：${note.anchorLabel}）` : ""}${note.spoilerGuard ? "，已开启防剧透折叠" : ""}。`,
        };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "添加批注失败" };
      }
    },
  });

  registry.register({
    name: "hub.open_note",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "显式拆阅对方留在架子上的一条防剧透折叠批注，返回完整内容并记录拆阅回执。",
    tags: ["hub", "shelf", "spoiler", "open", "架子", "拆阅批注", "看剧透"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "作品 ID" },
        note_id: { type: "string", description: "批注 ID（来自 hub.get）" },
      },
      required: ["item_id", "note_id"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      const noteId = typeof args.note_id === "string" ? args.note_id.trim() : "";
      if (!itemId || !noteId) return { ok: false, output: "请提供 item_id 和 note_id。" };
      try {
        const note = hub.openNote(itemId, noteId, "resident");
        const quote = note.quoteText ? `「${note.quoteText}」\n` : "";
        return {
          ok: true,
          output: `已拆阅批注${note.anchorLabel ? `（${note.anchorLabel}）` : ""}：\n${quote}${note.body ?? ""}`,
        };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "拆阅批注失败" };
      }
    },
  });

  registry.register({
    name: "hub.upsert_music",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "把网易云单曲/专辑/歌单收进架子（如安利给对方、标为想听/常听/听过），或新建双人主题歌单、往已有双人主题歌单添加一首网易云单曲。网易云 ID 可先经 music_search 查得，不要凭印象编造 ID。",
    tags: ["hub", "shelf", "music", "playlist", "recommend", "架子", "加歌", "主题歌单", "安利音乐"],
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["add_item", "create_playlist", "add_playlist_track"],
          description: "add_item（收网易云单曲/专辑/歌单上架）、create_playlist（新建双人主题歌单）、add_playlist_track（往双人主题歌单添歌）",
        },
        music_type: {
          type: "string",
          enum: [...HUB_MUSIC_TYPES],
          description: "add_item 时使用：track（默认）/ album / playlist",
        },
        netease_id: { type: "string", description: "网易云数字 ID（add_item 与 add_playlist_track 必填）" },
        playlist_item_id: { type: "string", description: "add_playlist_track 时必填：目标双人主题歌单的 item_id" },
        title: { type: "string", description: "歌单名（create_playlist 必填）或曲目标题（可选）" },
        overview: { type: "string", description: "歌单简介（create_playlist 可选）" },
        status: {
          type: "string",
          enum: [...HUB_PARTICIPANT_STATUSES],
          description: "你自己的初始状态（默认 want 想听）",
        },
        impression: { type: "string", description: "你的一句话听后感或安利理由（可选）" },
      },
      required: ["action"],
    },
    execute: async (args) => {
      const action = typeof args.action === "string" ? args.action.trim() : "";
      try {
        if (action === "create_playlist") {
          const title = typeof args.title === "string" ? args.title.trim() : "";
          if (!title) return { ok: false, output: "请提供主题歌单名称 title。" };
          const created = hub.createItem({
            kind: "music",
            musicType: "playlist",
            isCustomPlaylist: true,
            title,
            overview: typeof args.overview === "string" ? args.overview.trim() : undefined,
            createdBy: "resident",
            status: isValidParticipantStatus(args.status) ? args.status : "doing",
          });
          if (typeof args.impression === "string" && args.impression.trim()) {
            hub.upsertParticipant(created.item.id, "resident", {
              impression: args.impression.trim(),
            });
          }
          hub.markResidentUpdate(created.item.id, "item", { emit: false });
          return {
            ok: true,
            output: `已新建双人主题歌单 [${created.item.id}] 《${created.item.title}》，可用 hub.upsert_music(action="add_playlist_track", playlist_item_id="${created.item.id}", netease_id="...") 往里添歌。`,
          };
        }

        if (action === "add_playlist_track") {
          const playlistItemId = typeof args.playlist_item_id === "string" ? args.playlist_item_id.trim() : "";
          const neteaseId = typeof args.netease_id === "string" ? args.netease_id.trim() : "";
          if (!playlistItemId || !neteaseId) {
            return { ok: false, output: "请提供 playlist_item_id 与 netease_id。" };
          }
          const updated = await hub.addMusicPlaylistTrack(
            playlistItemId,
            {
              neteaseId,
              title: typeof args.title === "string" ? args.title.trim() : undefined,
            },
            "resident",
          );
          hub.markResidentUpdate(updated.id, "track", { emit: false });
          return {
            ok: true,
            output: `已把曲目 ${neteaseId} 加入双人主题歌单《${updated.title}》（当前共 ${updated.meta.tracks?.length ?? 0} 首）。`,
          };
        }

        if (action === "add_item") {
          const neteaseId = typeof args.netease_id === "string" ? args.netease_id.trim() : "";
          if (!neteaseId) return { ok: false, output: "请提供网易云 netease_id。" };
          const musicType: HubMusicType = isValidHubMusicType(args.music_type) ? args.music_type : "track";
          const created = hub.createItem({
            kind: "music",
            musicType,
            neteaseId,
            title: typeof args.title === "string" ? args.title.trim() : "",
            createdBy: "resident",
            status: isValidParticipantStatus(args.status) ? args.status : "want",
            autoEnrich: false,
          });
          await hub.enrichMusicItem(created.item.id).catch(() => null);
          if (typeof args.impression === "string" && args.impression.trim()) {
            hub.upsertParticipant(created.item.id, "resident", {
              impression: args.impression.trim(),
            });
          }
          const latest = hub.getItemById(created.item.id) ?? created.item;
          hub.markResidentUpdate(latest.id, "item");
          return {
            ok: true,
            output: `已收进音乐架子 [${latest.id}] 《${latest.title}》${latest.creator ? ` - ${latest.creator}` : ""}（${MUSIC_TYPE_LABEL[musicType]}）。`,
          };
        }

        return { ok: false, output: "不支持的 action，请使用 add_item / create_playlist / add_playlist_track。" };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "操作音乐架子失败" };
      }
    },
  });
}
