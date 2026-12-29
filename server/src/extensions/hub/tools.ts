import type { ToolRegistry, WatchInviteCardRecord, WatchInviteSourceRecord } from "../../tools/registry.ts";
import { ensurePathWithinRoot, normalizeOpenListPath } from "./openlist.ts";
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
 * - hub.list / hub.get：查架子与详情（影视 / 音乐 / 书房；影视与书房按自己进度防剧透）
 * - hub.upsert：全品类统一入架/建档/补录（影视、书籍、网易云音乐与双人主题歌单添歌）
 * - hub.update_progress / hub.add_note：仅允许写 actor='resident'
 * - hub.open_note：显式拆阅对方一条剧透折叠批注并记录回执
 * - hub.book_toc / hub.book_read_chapter：查电子书目录、按字数预算逐章阅读电子书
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
      "查看双方共享的架子列表（影视、音乐、书房），可按品类（all/screen/music/book）、状态（want/doing/done/paused/dropped）、参与者（user/resident）或关键词筛选。",
    tags: [
      "hub",
      "shelf",
      "movie",
      "tv",
      "screen",
      "music",
      "song",
      "album",
      "playlist",
      "book",
      "reading",
      "架子",
      "书架",
      "影视",
      "音乐",
      "书",
      "歌单",
      "常听",
      "在读",
      "看过的",
    ],
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["all", "screen", "music", "book"],
          description: "筛选品类：all（全部，默认）、screen（影视）、music（音乐）、book（书）",
        },
        status: {
          type: "string",
          enum: [...HUB_PARTICIPANT_STATUSES],
          description: "按状态筛选（影视：想看/在看/看过；音乐：想听/常听/听过；书：想读/在读/读过）",
        },
        actor: {
          type: "string",
          enum: ["user", "resident"],
          description: "筛选谁的记录（可选）",
        },
        query: { type: "string", description: "标题、作者、歌手、主创或标签关键词（可选）" },
        playable_only: {
          type: "boolean",
          description: "仅筛选影院中已刮削入库且绑定了 OpenList 片源、可直接用 IINA 播放的影视作品（可选，配合 kind='screen' 使用）",
        },
        limit: { type: "integer", description: "返回条数（1..50，默认 20）" },
      },
    },
    execute: async (args) => {
      const rawKind = typeof args.kind === "string" ? args.kind.trim().toLowerCase() : "all";
      const kind: HubItemKind | "all" =
        rawKind === "screen" || rawKind === "music" || rawKind === "book" || rawKind === "all"
          ? rawKind
          : "all";
      const status = isValidParticipantStatus(args.status) ? args.status : undefined;
      const actor: HubActor | undefined =
        args.actor === "user" || args.actor === "resident" ? args.actor : undefined;
      const query = typeof args.query === "string" ? args.query.trim() : undefined;
      const playableOnly = args.playable_only === true;
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(50, Math.floor(args.limit)))
          : 20;

      const items = hub.listItems({
        kind: playableOnly ? "screen" : kind,
        status,
        actor,
        query,
        playableOnly,
        limit,
      });
      if (items.length === 0) {
        return {
          ok: true,
          output: playableOnly
            ? "影院里目前没有已绑定 OpenList 片源的可直连影视作品。"
            : "架子上目前没有符合条件的作品。",
        };
      }

      const lines = items.map((s, idx) => {
        const it = s.item;
        const yr = it.year ? `（${it.year}）` : "";
        const hasOpenListSource =
          it.kind === "screen" &&
          it.meta.watchSource?.kind === "openlist" &&
          Boolean(it.meta.watchSource.openlistPath);
        const kindTag =
          it.kind === "music"
            ? `[音乐·${it.meta.isCustomPlaylist ? "主题歌单" : MUSIC_TYPE_LABEL[(it.meta.musicType as HubMusicType) ?? "track"] ?? "单曲"}]`
            : it.kind === "book"
              ? `[书${it.meta.hasContent && it.meta.format ? `·${String(it.meta.format).toUpperCase()}` : ""}]`
              : hasOpenListSource
                ? "[影视·片库可播]"
                : "[影视]";
        const creatorPart = (it.kind === "music" || it.kind === "book") && it.creator ? ` - ${it.creator}` : "";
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
            : it.kind === "book"
              ? it.meta.hasContent && typeof it.meta.chapterCount === "number"
                ? ` · ${it.meta.chapterCount} 章可阅读`
                : " · 手账"
              : ` · 剧情 ${s.plotCount}`;
        return `${idx + 1}. ${kindTag} [${it.id}] 《${it.title}》${creatorPart}${yr} | ${u} / ${r} | 批注 ${s.noteCount}${extraCount}`;
      });
      return {
        ok: true,
        output: `架子列表（共 ${items.length} 项）：\n${lines.join("\n")}\n\n可用 hub.get(item_id="...") 查看详情、目录/曲目表与批注；有电子书正文的书可用 hub.book_toc / hub.book_read_chapter 阅读。`,
      };
    },
  });

  registry.register({
    name: "hub.get",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "查看架子上某部影视、音乐或书籍作品的客观资料、双方状态与感想，以及批注/摘录/曲目表（影视与书籍超出你进度的剧透内容会自动折叠隐藏正文）。",
    tags: ["hub", "shelf", "detail", "spoiler", "music", "book", "架子", "作品详情", "剧情", "曲目", "书籍", "批注"],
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
        } else if (item.kind === "book") {
          const hasContent = item.meta.hasContent === true;
          const fmt = item.meta.format ? String(item.meta.format).toUpperCase() : null;
          lines.push(
            `形态：书房 · ${hasContent ? `已导入电子书（${fmt ?? "文本"}，共 ${item.meta.chapterCount ?? 0} 章，约 ${item.meta.totalChars ?? 0} 字）` : "纸质/外站手账（无电子书正文）"}`,
          );
          if (item.creator) lines.push(`作者：${item.creator}`);
          if (item.meta.publisher) lines.push(`出版社：${item.meta.publisher}`);
          if (item.meta.isbn) lines.push(`ISBN：${item.meta.isbn}`);
          if (item.tags.length > 0) lines.push(`标签：${item.tags.join(" / ")}`);
          if (item.overview) lines.push(`简介：${item.overview}`);
          if (hasContent) {
            lines.push(`阅读工具：可用 hub.book_toc(item_id="${item.id}") 看目录，hub.book_read_chapter(item_id="${item.id}", chapter=1) 逐章阅读。`);
          }
        } else {
          if (item.creator) lines.push(`主创/导演：${item.creator}`);
          if (item.tags.length > 0) lines.push(`类型：${item.tags.join(" / ")}`);
          if (item.meta.cast && item.meta.cast.length > 0) {
            lines.push(`主演：${item.meta.cast.join("、")}`);
          }
          if (item.overview) lines.push(`简介：${item.overview}`);
          if (item.meta.watchSource?.kind === "openlist" && item.meta.watchSource.openlistPath) {
            lines.push(
              `片源状态：已绑定 OpenList 影院片库（${item.meta.watchSource.openlistIsDir ? "剧集目录" : "影片文件"}，对方在影院点卡片即可一键唤起 IINA 播放）`,
            );
          }
        }
        const threadHint = hub.formatMemoryThreadHint(item.memoryThreadPath);
        if (threadHint) {
          lines.push(`关联笔记：${threadHint}（如需回看可调 read）`);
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
          const byId = new Map(notes.map((n) => [n.id, n]));
          const repliesByRoot = new Map<string, typeof notes>();
          const roots: typeof notes = [];
          for (const n of notes) {
            if (n.replyToNoteId && byId.has(n.replyToNoteId)) {
              const list = repliesByRoot.get(n.replyToNoteId) ?? [];
              list.push(n);
              repliesByRoot.set(n.replyToNoteId, list);
            } else {
              roots.push(n);
            }
          }
          const formatNoteLine = (n: (typeof notes)[number], indent = ""): string => {
            const who = n.actor === "resident" ? "自己" : "对方";
            const loc = !indent && n.anchorLabel ? ` @${n.anchorLabel}` : "";
            if (n.locked) {
              return `${indent}${indent ? "↳" : "-"} [${n.id}] ${who}${loc} 留了一条批注（超出你当前进度，防剧透折叠中；如确定想提前看可调 hub.open_note(item_id="${item.id}", note_id="${n.id}")）`;
            }
            const quote = n.quoteText ? `「${n.quoteText}」— ` : "";
            return `${indent}${indent ? "↳" : "-"} [${n.id}] ${who}${loc}：${quote}${n.body}`;
          };
          for (const root of roots) {
            lines.push(formatNoteLine(root));
            const children = repliesByRoot.get(root.id) ?? [];
            for (const child of children) {
              lines.push(formatNoteLine(child, "  "));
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
    name: "hub.upsert",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "往共享架子里添加或补录任意品类的作品目录（影视 screen、音乐 music、书籍 book）：可把聊到的电影/剧集或书收进想看/想读，把网易云单曲/专辑/歌单收上架子，或新建双人主题歌单、往主题歌单添歌（网易云 ID 请先用 music_search 查得，不要凭印象编造）。",
    tags: [
      "hub",
      "shelf",
      "upsert",
      "add",
      "screen",
      "movie",
      "book",
      "music",
      "playlist",
      "recommend",
      "架子",
      "书架",
      "加书",
      "加剧",
      "加歌",
      "主题歌单",
      "安利",
    ],
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["screen", "music", "book"],
          description: "作品品类：screen（影视）、music（音乐）、book（书）",
        },
        title: { type: "string", description: "作品名/书名/歌单名（screen/book/新建主题歌单必填）" },
        subtitle: { type: "string", description: "副标题或原名（可选）" },
        creator: { type: "string", description: "作者 / 导演 / 主创（可选）" },
        year: { type: "integer", description: "出版/上映年份（可选）" },
        overview: { type: "string", description: "简短客观简介（可选）" },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "类型或主题标签数组（可选）",
        },
        isbn: { type: "string", description: "书籍 ISBN（book 可选）" },
        publisher: { type: "string", description: "出版社（book 可选）" },
        media_type: {
          type: "string",
          enum: ["tv", "movie"],
          description: "影视类型 tv 或 movie（screen 可选）",
        },
        music_action: {
          type: "string",
          enum: ["add_item", "create_playlist", "add_playlist_track"],
          description:
            "kind=music 时使用：add_item（收网易云单曲/专辑/歌单上架，默认）、create_playlist（新建双人主题歌单）、add_playlist_track（往双人主题歌单添歌）",
        },
        music_type: {
          type: "string",
          enum: [...HUB_MUSIC_TYPES],
          description: "kind=music 且 add_item 时使用：track（默认）/ album / playlist",
        },
        netease_id: { type: "string", description: "网易云数字 ID（kind=music 收歌或添歌时必填）" },
        playlist_item_id: { type: "string", description: "目标双人主题歌单的 item_id（往歌单添歌时必填）" },
        status: {
          type: "string",
          enum: [...HUB_PARTICIPANT_STATUSES],
          description: "你自己的初始状态（默认 want；新建主题歌单默认 doing）",
        },
        impression: { type: "string", description: "你的一句话感想或安利理由（可选）" },
        memory_thread_path: {
          type: "string",
          description:
            "可选：关联的 memory/threads 笔记相对路径（如 threads/xxx.md）；留空串可解绑已有作品的关联",
        },
      },
      required: ["kind"],

    },
    execute: async (args) => {
      const kindRaw = typeof args.kind === "string" ? args.kind.trim().toLowerCase() : "";
      if (kindRaw !== "screen" && kindRaw !== "music" && kindRaw !== "book") {
        return { ok: false, output: "kind 必须是 screen、music 或 book。" };
      }
      const kind: HubItemKind = kindRaw;
      const title = typeof args.title === "string" ? args.title.trim() : "";
      const subtitle = typeof args.subtitle === "string" ? args.subtitle.trim() : undefined;
      const creator = typeof args.creator === "string" ? args.creator.trim() : undefined;
      const year = typeof args.year === "number" && Number.isFinite(args.year) ? Math.floor(args.year) : undefined;
      const overview = typeof args.overview === "string" ? args.overview.trim() : undefined;
      const tags = Array.isArray(args.tags)
        ? args.tags.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
        : undefined;
      const status = isValidParticipantStatus(args.status) ? args.status : undefined;
      const impression = typeof args.impression === "string" && args.impression.trim() ? args.impression.trim() : undefined;
      const hasMemoryThreadArg = Object.prototype.hasOwnProperty.call(args, "memory_thread_path");
      const rawMemoryThreadPath = hasMemoryThreadArg
        ? (args.memory_thread_path as string | null | undefined)
        : undefined;

      try {
        if (kind === "music") {
          const explicitAction = typeof args.music_action === "string" ? args.music_action.trim() : "";
          const playlistItemId = typeof args.playlist_item_id === "string" ? args.playlist_item_id.trim() : "";
          const neteaseId = typeof args.netease_id === "string" ? args.netease_id.trim() : "";
          const action =
            explicitAction ||
            (playlistItemId ? "add_playlist_track" : !neteaseId && title ? "create_playlist" : "add_item");

          if (action === "create_playlist") {
            if (!title) return { ok: false, output: "新建双人主题歌单请提供 title。" };
            const created = hub.createItem({
              kind: "music",
              musicType: "playlist",
              isCustomPlaylist: true,
              title,
              overview,
              tags,
              ...(hasMemoryThreadArg ? { memoryThreadPath: rawMemoryThreadPath } : {}),
              createdBy: "resident",
              status: status ?? "doing",
            });
            if (impression) {
              hub.upsertParticipant(created.item.id, "resident", { impression });
            }
            hub.markResidentUpdate(created.item.id, "item", { emit: false });
            const threadHint = hub.formatMemoryThreadHint(created.item.memoryThreadPath);
            return {
              ok: true,
              output: `已新建双人主题歌单 [${created.item.id}] 《${created.item.title}》${threadHint ? `（关联笔记：${threadHint}）` : ""}，可用 hub.upsert(kind="music", music_action="add_playlist_track", playlist_item_id="${created.item.id}", netease_id="...") 往里添歌。`,
            };
          }

          if (action === "add_playlist_track") {
            if (!playlistItemId || !neteaseId) {
              return { ok: false, output: "往双人主题歌单添歌请提供 playlist_item_id 与 netease_id。" };
            }
            const updated = await hub.addMusicPlaylistTrack(
              playlistItemId,
              { neteaseId, title: title || undefined },
              "resident",
            );
            hub.markResidentUpdate(updated.id, "track", { emit: false });
            return {
              ok: true,
              output: `已把曲目 ${neteaseId} 加入双人主题歌单《${updated.title}》（当前共 ${updated.meta.tracks?.length ?? 0} 首）。`,
            };
          }

          if (action === "add_item") {
            if (!neteaseId) return { ok: false, output: "收网易云音乐上架子请提供 netease_id。" };
            const musicType: HubMusicType = isValidHubMusicType(args.music_type) ? args.music_type : "track";
            const created = hub.createItem({
              kind: "music",
              musicType,
              neteaseId,
              title,
              ...(hasMemoryThreadArg ? { memoryThreadPath: rawMemoryThreadPath } : {}),
              createdBy: "resident",
              status: status ?? "want",
              autoEnrich: false,
            });
            await hub.enrichMusicItem(created.item.id).catch(() => null);
            if (impression) {
              hub.upsertParticipant(created.item.id, "resident", { impression });
            }
            const latest = hub.getItemById(created.item.id) ?? created.item;
            hub.markResidentUpdate(latest.id, "item");
            const threadHint = hub.formatMemoryThreadHint(latest.memoryThreadPath);
            return {
              ok: true,
              output: `已收进音乐架子 [${latest.id}] 《${latest.title}》${latest.creator ? ` - ${latest.creator}` : ""}（${MUSIC_TYPE_LABEL[musicType]}${threadHint ? `，关联笔记：${threadHint}` : ""}）。`,
            };
          }

          return { ok: false, output: "不支持的 music_action，请使用 add_item / create_playlist / add_playlist_track。" };
        }

        // screen / book：按标题 matchKey 去重，已有则复用并更新自己的状态/感想，否则新建
        if (!title) {
          return { ok: false, output: kind === "book" ? "请提供书名 title。" : "请提供作品名 title。" };
        }

        const existing = hub.findItemByTitle(kind, title);
        if (existing) {
          let threadNote = "";
          if (hasMemoryThreadArg) {
            const updatedItem = hub.setMemoryThreadPath(existing.id, rawMemoryThreadPath);
            const hint = hub.formatMemoryThreadHint(updatedItem.memoryThreadPath);
            threadNote = hint ? `；已关联笔记 ${hint}` : "；已解除关联笔记";
          }
          const patchPart: Parameters<HubService["upsertParticipant"]>[2] = {};
          if (status) patchPart.status = status;
          if (impression) patchPart.impression = impression;
          if (Object.keys(patchPart).length > 0) {
            hub.upsertParticipant(existing.id, "resident", patchPart);
            hub.markResidentUpdate(existing.id, "progress", { emit: false });
          }
          return {
            ok: true,
            output: `架子上已有${kind === "book" ? "这本书" : "这部影视"} [${existing.id}] 《${existing.title}》${existing.creator ? ` - ${existing.creator}` : ""}，已直接关联${Object.keys(patchPart).length > 0 ? "并更新了你的记录" : ""}${threadNote}。`,
          };
        }

        const created = hub.createItem({
          kind,
          title,
          subtitle,
          creator,
          year,
          overview,
          tags,
          ...(hasMemoryThreadArg ? { memoryThreadPath: rawMemoryThreadPath } : {}),
          ...(kind === "book"
            ? {
                isbn: typeof args.isbn === "string" ? args.isbn.trim() : undefined,
                publisher: typeof args.publisher === "string" ? args.publisher.trim() : undefined,
              }
            : {
                mediaType: args.media_type === "tv" || args.media_type === "movie" ? args.media_type : undefined,
              }),
          createdBy: "resident",
          status: status ?? "want",
          recommendationNote: impression,
        });
        if (impression) {
          hub.upsertParticipant(created.item.id, "resident", { impression });
        }
        hub.markResidentUpdate(created.item.id, "item", { emit: false });
        const threadHint = hub.formatMemoryThreadHint(created.item.memoryThreadPath);
        return {
          ok: true,
          output: `已收进${kind === "book" ? "书" : "影视"}架子 [${created.item.id}] 《${created.item.title}》${created.item.creator ? ` - ${created.item.creator}` : ""}（${getHubStatusLabel(kind, status ?? "want")}${threadHint ? `，关联笔记：${threadHint}` : ""}）。`,
        };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "操作架子失败" };
      }
    },
  });

  registry.register({
    name: "hub.update_progress",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "更新你自己（resident）在架子上某部影视、音乐或书籍作品的状态、进度（影视支持 season/episode/position_sec；书籍支持 chapter/para）、态度标签、一句话感想，或绑定/解绑关联的 memory/threads 长线笔记路径（memory_thread_path）。只能修改自己的记录，不能改对方记录。",
    tags: ["hub", "shelf", "progress", "impression", "music", "book", "thread", "架子", "更新进度", "写感想", "打标签", "关联笔记"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "作品 ID" },
        status: {
          type: "string",
          enum: [...HUB_PARTICIPANT_STATUSES],
          description: "你的状态：want / doing / done / paused / dropped",
        },
        season: { type: "integer", description: "当前看到的季数（影视可选）" },
        episode: { type: "integer", description: "当前看到的集数（影视可选）" },
        position_sec: { type: "integer", description: "当前播放秒数（影视可选）" },
        chapter: { type: "integer", description: "当前读到的章号，从 1 开始（书房可选）" },
        para: { type: "integer", description: "当前读到的段落索引，从 0 开始（书房可选）" },
        progress_label: { type: "string", description: "人类可读进度，如 S1E03 23:40 或 第 5 章（可选）" },
        stance: {
          type: "string",
          enum: [...HUB_STANCES],
          description: "轻量定性态度：loved / liked / mixed / meh（可选）",
        },
        impression: { type: "string", description: "你的一句话总感想（可选）" },
        memory_thread_path: {
          type: "string",
          description:
            "可选：绑定到某篇 memory/threads 笔记的相对路径（如 threads/xxx.md）；传空字符串 \"\" 可解绑",
        },
      },
      required: ["item_id"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      if (!itemId) return { ok: false, output: "请提供 item_id。" };
      try {
        const hasMemoryThreadArg = Object.prototype.hasOwnProperty.call(args, "memory_thread_path");
        let threadSuffix = "";
        if (hasMemoryThreadArg) {
          const updatedItem = hub.setMemoryThreadPath(
            itemId,
            args.memory_thread_path as string | null | undefined,
          );
          const hint = hub.formatMemoryThreadHint(updatedItem.memoryThreadPath);
          threadSuffix = hint ? `关联笔记：${hint}` : "已解除关联笔记";
        }
        const participantPatch = {
          ...(isValidParticipantStatus(args.status) ? { status: args.status } : {}),
          ...(typeof args.season === "number" ? { season: args.season } : {}),
          ...(typeof args.episode === "number" ? { episode: args.episode } : {}),
          ...(typeof args.position_sec === "number" ? { positionSec: args.position_sec } : {}),
          ...(typeof args.chapter === "number" ? { chapter: args.chapter } : {}),
          ...(typeof args.para === "number" ? { para: args.para } : {}),
          ...(typeof args.progress_label === "string" ? { progressLabel: args.progress_label } : {}),
          ...(isValidStance(args.stance) ? { stance: args.stance } : {}),
          ...(typeof args.impression === "string" ? { impression: args.impression } : {}),
        };
        if (hasMemoryThreadArg && Object.keys(participantPatch).length === 0) {
          return {
            ok: true,
            output: `已更新作品关联：${threadSuffix}`,
          };
        }
        const item = hub.getItemById(itemId);
        const updated = hub.upsertParticipant(itemId, "resident", participantPatch);
        const kind = item?.kind ?? "screen";
        hub.markResidentUpdate(itemId, "progress", { emit: false });
        return {
          ok: true,
          output: `已更新你的记录：${getHubStatusLabel(kind, updated.status)}${updated.progressLabel ? ` · ${updated.progressLabel}` : ""}${updated.stance ? ` · ${STANCE_LABEL[updated.stance]}` : ""}${updated.impression ? ` · 「${updated.impression}」` : ""}${threadSuffix ? ` · ${threadSuffix}` : ""}`,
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
      "为你自己（resident）在架子上某部影视、音乐或书籍作品添加一条第一人称心得批注或原文/台词/歌词摘录（影视与书籍默认附进度锚点并防剧透；音乐默认不防剧透）。",
    tags: ["hub", "shelf", "note", "excerpt", "lyrics", "book", "架子", "写批注", "乐评", "书摘", "台词摘录"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "作品 ID" },
        body: { type: "string", description: "你的批注、书评、乐评或心得正文" },
        note_type: {
          type: "string",
          enum: [...HUB_NOTE_TYPES],
          description:
            "note（批注/心得/吐槽/回应对方批注，默认；只要是在写评论或感想，即使附带了 quote_text 引用原文也一律用 note）或 excerpt（仅当你纯粹想收藏/摘录某句经典原文、台词或歌词本身时才用）",
        },
        quote_text: {
          type: "string",
          description:
            "引用的原文句子、台词或歌词（书籍顶层批注必填，需摘自正文原句以便在阅读器正文划线挂载；回复已有批注或影视/音乐可选）",
        },
        season: { type: "integer", description: "锚点季数（影视可选）" },
        episode: { type: "integer", description: "锚点集数（影视可选）" },
        chapter: { type: "integer", description: "锚点章号，从 1 开始（书籍可选）" },
        para: { type: "integer", description: "锚点段落索引，从 0 开始（书籍可选）" },
        anchor_label: {
          type: "string",
          description:
            "锚点标签（可选；书籍传入 chapter/para 时会自动生成统一的「第 X 章 · 第 Y 段」标签，无需填写自定义标题；影视/音乐或无章号纸质书可填，如 第 3 集 / 副歌 / 序言）",
        },
        spoiler_guard: { type: "boolean", description: "是否对进度落后的对方折叠防剧透（影视/书籍有锚点默认 true；音乐默认 false）" },
        reply_to_note_id: {
          type: "string",
          description:
            "可选：回复某条已有批注的 note_id（来自 hub.get），把新纸条贴在该条批注下面两层接茬；未显式传章节/集数时自动继承原批注的位置与防剧透状态",
        },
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
          ...(typeof args.chapter === "number" ? { chapter: args.chapter } : {}),
          ...(typeof args.para === "number" ? { para: args.para } : {}),
          ...(typeof args.anchor_label === "string" ? { anchorLabel: args.anchor_label } : {}),
          ...(typeof args.spoiler_guard === "boolean" ? { spoilerGuard: args.spoiler_guard } : {}),
          ...(typeof args.reply_to_note_id === "string" && args.reply_to_note_id.trim()
            ? { replyToNoteId: args.reply_to_note_id.trim() }
            : {}),
        });
        return {
          ok: true,
          output: `${note.replyToNoteId ? `已贴在批注 [${note.replyToNoteId}] 下接茬` : "已记录批注"} [${note.id}]${note.anchorLabel ? `（位置：${note.anchorLabel}）` : ""}${note.spoilerGuard ? "，已开启防剧透折叠" : ""}。`,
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
    name: "hub.book_toc",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "查看架子上某本已导入电子书的章节目录、每章字数与段落数，以及双方当前读到的章号。",
    tags: ["hub", "book", "toc", "chapters", "reading", "书架", "目录", "章节", "读书"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "书籍 ID（来自 hub.list）" },
        offset: { type: "integer", description: "目录分页起始索引（从 0 开始，默认 0）" },
        limit: { type: "integer", description: "每次返回章数（1..100，默认 60）" },
      },
      required: ["item_id"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      if (!itemId) return { ok: false, output: "请提供 item_id。" };
      try {
        const toc = hub.getBookToc(itemId);
        const threadHint = hub.formatMemoryThreadHint(toc.memoryThreadPath);
        if (!toc.hasContent) {
          return {
            ok: true,
            output: `《${toc.title}》目前是纸质/外站手账，还没有导入电子书正文，因此没有章节目录。${threadHint ? `\n关联笔记：${threadHint}` : ""}`,
          };
        }
        const offset =
          typeof args.offset === "number" && Number.isFinite(args.offset) && args.offset > 0
            ? Math.floor(args.offset)
            : 0;
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(100, Math.floor(args.limit)))
            : 60;
        const slice = toc.chapters.slice(offset, offset + limit);
        const lines: string[] = [];
        lines.push(`《${toc.title}》目录（共 ${toc.chapterCount} 章，约 ${toc.totalChars} 字）：`);
        const uPos = toc.participants.user
          ? toc.participants.user.chapterIndex > 0
            ? `第 ${toc.participants.user.chapterIndex} 章`
            : getHubStatusLabel("book", toc.participants.user.status)
          : "未标记";
        const rPos = toc.participants.resident
          ? toc.participants.resident.chapterIndex > 0
            ? `第 ${toc.participants.resident.chapterIndex} 章`
            : getHubStatusLabel("book", toc.participants.resident.status)
          : "未标记";
        lines.push(`当前进度：对方 ${uPos} / 自己 ${rPos}`);
        if (threadHint) {
          lines.push(`关联笔记：${threadHint}`);
        }
        lines.push("");
        for (const ch of slice) {
          lines.push(`${ch.chapterIndex}. ${ch.title}（${ch.charCount} 字 · ${ch.paraCount} 段）`);
        }
        if (offset + slice.length < toc.chapters.length) {
          lines.push(`\n（还有 ${toc.chapters.length - offset - slice.length} 章，可传 offset=${offset + slice.length} 继续查看）`);
        }
        return { ok: true, output: lines.join("\n") };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "读取目录失败" };
      }
    },
  });

  registry.register({
    name: "hub.book_read_chapter",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "读取架子上某本电子书的指定章节正文（带段落编号 [P0]、[P1]... 与单次字数上限），并附本章对你已解锁的批注；超长章节可用 offset_para 继续往下读。读完后可用 hub.update_progress(chapter=...) 更新自己的进度，或用 hub.add_note(chapter=..., para=...) 留批注/摘录。",
    tags: ["hub", "book", "read", "chapter", "reading", "书架", "读书", "看书", "章节正文"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "书籍 ID（来自 hub.list）" },
        chapter: { type: "integer", description: "要读的章号（从 1 开始）" },
        offset_para: { type: "integer", description: "起始段落号（从 0 开始，默认 0，超长章翻页续读时传入）" },
        max_chars: { type: "integer", description: "本次最多读取字符数（可选，受系统单次字数上限约束）" },
      },
      required: ["item_id", "chapter"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      const chapter =
        typeof args.chapter === "number" && Number.isFinite(args.chapter) ? Math.floor(args.chapter) : 0;
      if (!itemId || chapter < 1) {
        return { ok: false, output: "请提供有效的 item_id 和正整数 chapter（从 1 开始）。" };
      }
      try {
        const res = hub.readBookChapterForResident(itemId, chapter, {
          ...(typeof args.offset_para === "number" ? { offsetPara: args.offset_para } : {}),
          ...(typeof args.max_chars === "number" ? { maxChars: args.max_chars } : {}),
        });
        const lines: string[] = [];
        lines.push(
          `《${res.bookTitle}》第 ${res.chapterIndex}/${res.totalChapters} 章：${res.chapterTitle}（展示 P${res.startPara}–P${res.endPara} / 共 ${res.totalParas} 段）`,
        );
        if (res.startPara === 0 && res.memoryThreadPath) {
          const threadHint = hub.formatMemoryThreadHint(res.memoryThreadPath);
          if (threadHint) {
            lines.push(`关联笔记：${threadHint}`);
          }
        }
        lines.push("");
        for (const p of res.paragraphs) {
          lines.push(`[P${p.index}] ${p.text}`);
        }
        if (res.hasMoreInChapter) {
          lines.push("");
          lines.push(
            `（本章尚未读完，可继续调用 hub.book_read_chapter(item_id="${itemId}", chapter=${res.chapterIndex}, offset_para=${res.endPara + 1}) 续读）`,
          );
        } else if (res.chapterIndex < res.totalChapters) {
          lines.push("");
          lines.push(`（本章已读完，下一章是第 ${res.chapterIndex + 1} 章）`);
        } else {
          lines.push("");
          lines.push("（已是全书最后一章末尾）");
        }

        if (res.unlockedNotes.length > 0 || res.lockedNotesCount > 0) {
          lines.push("");
          lines.push("本章批注：");
          for (const n of res.unlockedNotes) {
            const who = n.actor === "resident" ? "自己" : "对方";
            const loc = n.anchorLabel ? ` @${n.anchorLabel}` : "";
            const q = n.quoteText ? `「${n.quoteText}」— ` : "";
            lines.push(`- [${n.id}] ${who}${loc}：${q}${n.body}`);
          }
          if (res.lockedNotesCount > 0) {
            lines.push(
              `- 另有 ${res.lockedNotesCount} 条对方在本章留下的批注因防剧透暂未解锁（更新自己的进度到此章/段后自动解锁）`,
            );
          }
        }
        return { ok: true, output: lines.join("\n") };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "读取章节失败" };
      }
    },
  });

  registry.register({
    name: "hub.invite_watch",
    tier: 3,
    security: "auto",
    searchPriority: 2,
    guard: ensureHubEnabled,
    description:
      "向对方发出一张「一起看电影/追剧」的聊天邀请卡。优先传入影院架子的 item_id（可用 hub.list(kind='screen', playable_only=true) 先查片库里可直接播的片子），会自动带上海报与 OpenList/IINA 直连片源，对方点「一起看」即可直接唤起播放器并开启伴看；若片子不在架子上也可直接传 title 发出邀请。",
    tags: [
      "hub",
      "cinema",
      "movie",
      "tv",
      "watch",
      "invite",
      "together",
      "openlist",
      "iina",
      "看电影",
      "一起看",
      "邀请",
      "邀约",
      "观影",
      "追剧",
    ],
    parameters: {
      type: "object",
      properties: {
        item_id: {
          type: "string",
          description: "影院架子里的影视作品 ID（来自 hub.list，可选；传入后自动附带海报与片源）",
        },
        title: {
          type: "string",
          description: "电影或剧集名称（未传 item_id 时必填；若架子上已有同名影视会自动关联）",
        },
        note: {
          type: "string",
          description: "附在邀请卡上的一句话邀约（可选，如「今晚一起把这部看完？」）",
        },
        episode_path: {
          type: "string",
          description: "若为 OpenList 剧集目录，可选指定要播放的某一集路径",
        },
        episode_label: {
          type: "string",
          description: "可选的集数或场次标注（如「第 3 集」「重温前半段」）",
        },
      },
    },
    execute: async (args, ctx) => {
      const rawItemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      const rawTitle = typeof args.title === "string" ? args.title.trim() : "";
      const note = typeof args.note === "string" ? args.note.trim() : "";
      const rawEpisodePath =
        typeof args.episode_path === "string" ? args.episode_path.trim() : "";
      const episodeLabel =
        typeof args.episode_label === "string" && args.episode_label.trim()
          ? args.episode_label.trim()
          : undefined;

      let shelfItem = rawItemId ? hub.getItemById(rawItemId) : null;
      if (rawItemId && !shelfItem) {
        return {
          ok: false,
          output: `架子上找不到 ID 为 "${rawItemId}" 的作品，请先用 hub.list(kind="screen") 确认 item_id，或直接传 title 发起邀请。`,
        };
      }
      if (shelfItem && shelfItem.kind !== "screen") {
        return {
          ok: false,
          output: `《${shelfItem.title}》不是影视作品（当前品类为 ${shelfItem.kind}），一起看电影邀请卡仅支持影视作品。`,
        };
      }
      if (!shelfItem) {
        if (!rawTitle) {
          return { ok: false, output: "请提供 item_id 或 title（电影/剧集名称）。" };
        }
        shelfItem = hub.findItemByTitle("screen", rawTitle);
      }

      const title = shelfItem?.title ?? rawTitle;
      const rawWs = shelfItem?.meta.watchSource;

      let episodePath: string | undefined;
      if (rawEpisodePath) {
        if (!rawWs || rawWs.kind !== "openlist" || rawWs.openlistIsDir !== true || !rawWs.openlistPath) {
          return {
            ok: false,
            output: `《${title}》未绑定 OpenList 剧集目录，不能指定 episode_path。如需标注集数或场次，请改用 episode_label。`,
          };
        }
        try {
          const validated = ensurePathWithinRoot(rawEpisodePath, rawWs.openlistPath);
          if (validated === normalizeOpenListPath(rawWs.openlistPath, "/")) {
            return {
              ok: false,
              output: `episode_path 不能是剧集目录本身（${rawWs.openlistPath}），请传入具体分集文件路径或省略该参数。`,
            };
          }
          episodePath = validated;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "分集路径不合法";
          return {
            ok: false,
            output: `指定的 episode_path 不在《${title}》绑定的 OpenList 剧集目录（${rawWs.openlistPath}）内：${msg}`,
          };
        }
      }

      const watchSource: WatchInviteSourceRecord | null = rawWs
        ? {
            kind: rawWs.kind,
            ...(rawWs.appName !== undefined ? { appName: rawWs.appName } : {}),
            ...(rawWs.bundleId !== undefined ? { bundleId: rawWs.bundleId } : {}),
            ...(rawWs.url !== undefined ? { url: rawWs.url } : {}),
            ...(rawWs.openlistPath !== undefined ? { openlistPath: rawWs.openlistPath } : {}),
            ...(rawWs.openlistIsDir !== undefined ? { openlistIsDir: rawWs.openlistIsDir } : {}),
            // 不固化瞬时 openlistLastFile 快照，确保点击时按服务端最新进度/实播记录续播
          }
        : null;
      const coverUrl =
        shelfItem?.coverUrl ??
        (shelfItem?.coverMediaHash ? `/api/v1/media/${shelfItem.coverMediaHash}` : undefined);

      const card: WatchInviteCardRecord = {
        id: crypto.randomUUID(),
        ...(shelfItem ? { itemId: shelfItem.id } : {}),
        title,
        ...(typeof shelfItem?.year === "number" ? { year: shelfItem.year } : {}),
        ...(shelfItem?.meta.mediaType === "movie" || shelfItem?.meta.mediaType === "tv"
          ? { mediaType: shelfItem.meta.mediaType }
          : {}),
        ...(shelfItem?.creator ? { creator: shelfItem.creator } : {}),
        ...(coverUrl ? { coverUrl } : {}),
        note,
        ...(episodePath ? { episodePath } : {}),
        ...(episodeLabel ? { episodeLabel } : {}),
        ...(watchSource ? { watchSource } : {}),
        createdAt: Date.now(),
      };

      if (!ctx.watchInvites) ctx.watchInvites = [];
      const matchKey = shelfItem ? `id:${shelfItem.id}` : `title:${title.toLowerCase()}`;
      const existingIdx = ctx.watchInvites.findIndex((c) => {
        const key = c.itemId ? `id:${c.itemId}` : `title:${c.title.toLowerCase()}`;
        return key === matchKey && (c.episodePath ?? "") === (episodePath ?? "");
      });
      if (existingIdx >= 0) {
        card.id = ctx.watchInvites[existingIdx]!.id;
        ctx.watchInvites[existingIdx] = card;
      } else {
        ctx.watchInvites.push(card);
      }
      ctx.onWatchInviteCard?.({
        ...card,
        ...(card.watchSource ? { watchSource: { ...card.watchSource } } : {}),
      });

      const sourceDesc =
        watchSource?.kind === "openlist" && watchSource.openlistPath
          ? "已附带 OpenList 片源（对方点「一起看」可直接唤起 IINA 并开启伴看）"
          : watchSource?.url
            ? "已附带网页播放链接（对方点「一起看」可打开链接并开启伴看）"
            : watchSource?.appName || watchSource?.bundleId
              ? `已附带播放器 ${watchSource.appName ?? watchSource.bundleId}`
              : "未绑定直连片源（对方点「一起看」会直接开启伴看模式）";
      return {
        ok: true,
        output: `已发出《${title}》${episodeLabel ? `（${episodeLabel}）` : ""}的观影邀请卡：${sourceDesc}。`,
      };
    },
  });
}
