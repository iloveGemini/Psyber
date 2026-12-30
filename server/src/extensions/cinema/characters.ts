import { DEFAULT_LLM_IMAGE_HARD_BYTES } from "../../core/image_compress.ts";
import { AsyncMutex } from "../../core/mutex.ts";
import type { CinemaProposalCardRecord } from "../../tools/registry.ts";
import {
  extractStructuredCharacters,
  extractVerifiedCharacters,
  type CinemaBridgeHealth,
  type CinemaCharacterImportItem,
  type CinemaCharacterImportResult,
  type CinemaCharacterItem,
  type CinemaCharacterProposal,
  type CinemaPluginHost,
  type CinemaProposalDecision,
} from "./types_and_helpers.ts";

export class CinemaCharactersManager {
  private readonly proposalMutex = new AsyncMutex();
  private characterProposals: CinemaCharacterProposal[] = [];

  constructor(private readonly host: CinemaPluginHost) {}

  async enqueueProposal(
    proposal: CinemaCharacterProposal,
    dedupePredicate: (p: CinemaCharacterProposal) => boolean,
  ): Promise<CinemaProposalCardRecord> {
    await this.proposalMutex.runExclusive(async () => {
      const dupIdx = this.characterProposals.findIndex(dedupePredicate);
      if (dupIdx >= 0) {
        const oldDup = this.characterProposals.splice(dupIdx, 1)[0];
        await this.discardBridgePreviewBestEffort(oldDup?.previewId);
      }
      this.characterProposals.push(proposal);
      this.emitProposalsUpdated();
    });
    return this.toProposalCard(proposal);
  }

  private formatCharacterAvatarProxyUrl(name: string, drama?: string, version?: string): string {
    const params = new URLSearchParams({ name });
    if (drama && drama.trim()) params.set("drama", drama.trim());
    if (version && version.trim()) params.set("v", version.trim());
    return `/api/v1/activities/cinema/avatar?${params.toString()}`;
  }

  listProposals(): CinemaCharacterProposal[] {
    return this.characterProposals.map((p) => ({ ...p }));
  }

  toProposalCard(proposal: CinemaCharacterProposal): CinemaProposalCardRecord {
    return {
      id: proposal.id,
      kind: proposal.kind,
      drama: proposal.drama,
      name: proposal.name,
      ...(proposal.oldName ? { oldName: proposal.oldName } : {}),
      aliases: proposal.aliases,
      visualTraits: proposal.visualTraits,
      currentOutfit: proposal.currentOutfit,
      speechRelations: proposal.speechRelations,
      previewUrl: proposal.previewUrl ?? null,
      hasExistingAvatar: proposal.hasExistingAvatar,
      existingAvatarUrl: proposal.existingAvatarUrl ?? null,
      sourceProgress: proposal.sourceProgress ?? null,
      ...(proposal.fromPanel !== undefined ? { fromPanel: proposal.fromPanel } : {}),
      createdAt: proposal.createdAt,
    };
  }

  private emitProposalsUpdated(): void {
    this.host.deps.onProposalsUpdated?.(this.listProposals());
  }

  private async discardBridgePreviewBestEffort(previewId?: string): Promise<void> {
    const pid = (previewId ?? "").trim();
    if (!pid) return;
    await this.host.bridgeJson("POST", "/api/characters/discard_preview", undefined, undefined, undefined, {
      preview_id: pid,
    }).catch(() => {});
  }

  async clearProposals(): Promise<void> {
    await this.proposalMutex.runExclusive(async () => {
      if (this.characterProposals.length === 0) return;
      const toDiscard = this.characterProposals
        .map((p) => p.previewId)
        .filter((id): id is string => Boolean(id));
      this.characterProposals = [];
      for (const pid of toDiscard) {
        await this.discardBridgePreviewBestEffort(pid);
      }
      this.emitProposalsUpdated();
    });
  }

  async clearProposalsForOtherDrama(nextDrama: string): Promise<void> {
    const clean = nextDrama.trim();
    if (!clean) return;
    await this.proposalMutex.runExclusive(async () => {
      const removed = this.characterProposals.filter((p) => p.drama && p.drama !== clean);
      if (removed.length === 0) return;
      this.characterProposals = this.characterProposals.filter((p) => !p.drama || p.drama === clean);
      for (const p of removed) {
        await this.discardBridgePreviewBestEffort(p.previewId);
      }
      this.emitProposalsUpdated();
    });
  }

  private async clearProposalsForRemovedCharacter(name: string, drama: string): Promise<void> {
    await this.proposalMutex.runExclusive(async () => {
      const removed = this.characterProposals.filter(
        (p) =>
          (!drama || !p.drama || p.drama === drama) &&
          ((p.kind === "update_still" && p.name === name) ||
            (p.kind === "rename" && p.oldName === name)),
      );
      if (removed.length === 0) return;
      const removedIds = new Set(removed.map((p) => p.id));
      this.characterProposals = this.characterProposals.filter((p) => !removedIds.has(p.id));
      for (const p of removed) {
        await this.discardBridgePreviewBestEffort(p.previewId);
      }
      this.emitProposalsUpdated();
    });
  }

  private mapBridgeCharacters(rawChars: unknown, resolvedDrama: string): CinemaCharacterItem[] {
    if (!Array.isArray(rawChars)) return [];
    return rawChars
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
      .map((c) => {
        const name = String(c.name ?? "").trim();
        const itemDrama = String(c.drama ?? resolvedDrama).trim();
        const hasAvatar = Boolean(c.has_avatar);
        const rawSource = String(c.avatar_source ?? "").trim();
        const avatarSource: "manual" | "still" | "" =
          rawSource === "manual" || rawSource === "still" ? rawSource : hasAvatar ? "still" : "";
        const updatedAt = typeof c.updated_at === "string" && c.updated_at ? c.updated_at : undefined;
        return {
          name,
          drama: itemDrama,
          aliases: String(c.aliases ?? "").trim(),
          visualTraits: String(c.visual_traits ?? "").trim(),
          currentOutfit: String(c.current_outfit ?? "").trim(),
          speechRelations: String(c.speech_relations ?? "").trim(),
          hasAvatar,
          ...(hasAvatar && name
            ? { avatarUrl: this.formatCharacterAvatarProxyUrl(name, itemDrama, updatedAt) }
            : {}),
          avatarSource,
          verified: c.verified !== false,
          ...(updatedAt ? { updatedAt } : {}),
        };
      })
      .filter((c) => c.name.length > 0);
  }

  async listCharacters(
    drama?: string,
    signal?: AbortSignal,
  ): Promise<{
    bridgeOk: boolean;
    error?: string;
    status?: number;
    drama: string;
    characters: CinemaCharacterItem[];
    proposals: CinemaCharacterProposal[];
  }> {
    const explicitDrama = (drama ?? "").trim();
    let targetDrama = this.host.resolveCurrentDramaName(drama);
    if (!this.host.hasBridgeConfigured()) {
      return {
        bridgeOk: false,
        error: "当前平台暂不支持内置伴看采集引擎（仅 macOS）",
        drama: "",
        characters: [],
        proposals: this.listProposals(),
      };
    }
    if (!this.host.isBridgeRunning()) {
      if (!targetDrama) {
        return {
          bridgeOk: true,
          drama: "",
          characters: [],
          proposals: this.listProposals(),
        };
      }
    } else if (!explicitDrama) {
      // 未显式指定 drama 时，先对齐进程内 /health 的活窗口状态，防止运行中关窗仍返回旧剧角色表
      const healthRes = await this.host.bridgeJson<CinemaBridgeHealth>(
        "GET",
        "/health",
        undefined,
        signal,
        Math.min(this.host.getCinemaConfig().timeoutMs, 1500),
      );
      if (healthRes.ok && healthRes.data?.has_window === false) {
        return {
          bridgeOk: true,
          drama: "",
          characters: [],
          proposals: this.listProposals(),
        };
      }
    }
    const res = await this.host.bridgeJson<{
      ok?: boolean;
      error?: string;
      drama?: string;
      characters?: Array<Record<string, unknown>>;
    }>("GET", "/api/characters", targetDrama ? { drama: targetDrama } : undefined, signal);
    const bridgeOk = Boolean(res.ok && res.data?.ok !== false);
    const rawRespDrama = res.ok && typeof res.data.drama === "string" ? res.data.drama.trim() : "";
    const resolvedDrama = rawRespDrama ? this.host.resolveUsableDrama(rawRespDrama) : targetDrama;
    const characters =
      bridgeOk && res.ok && resolvedDrama
        ? this.mapBridgeCharacters(res.data.characters, resolvedDrama)
        : [];
    return {
      bridgeOk,
      ...(!bridgeOk
        ? {
            error: !res.ok ? res.error : res.data?.error || "查询角色表失败",
            ...(!res.ok && res.status !== undefined ? { status: res.status } : {}),
          }
        : {}),
      drama: resolvedDrama,
      characters,
      proposals: this.listProposals(),
    };
  }

  syncCharactersIntoActiveSession(rawCharacters: unknown[], dramaHint?: string): void {
    const active = this.host.getActiveSession();
    if (!active) return;
    const cleanDrama = (dramaHint ?? "").trim();
    const activeDrama = typeof active.metadata.dramaName === "string" ? active.metadata.dramaName.trim() : "";
    if (cleanDrama && activeDrama && cleanDrama !== activeDrama) return;
    const structured = extractStructuredCharacters(rawCharacters);
    const verified = extractVerifiedCharacters(structured);
    const prevVerified = Array.isArray(active.metadata.verifiedCharacters)
      ? (active.metadata.verifiedCharacters as unknown[]).map((x) => String(x))
      : [];
    const changed =
      JSON.stringify(verified) !== JSON.stringify(prevVerified) ||
      structured.length !== Number(active.metadata.charactersCount ?? -1);
    if (!changed) return;
    this.host.updateSessionMetadata(active.id, {
      heartbeatAt: active.lastHeartbeatAt,
      metaPatch: {
        characters: structured,
        verifiedCharacters: verified,
        charactersCount: structured.length,
      },
      broadcast: true,
    });
  }

  async removeCharacter(
    name: string,
    drama?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; error?: string }> {
    const cleanName = name.trim();
    if (!cleanName) return { ok: false, error: "角色名不能为空" };
    const targetDrama = this.host.resolveCurrentDramaName(drama);
    if (!targetDrama) {
      return { ok: false, error: "暂未检测到视频窗口或剧名，无法移除角色" };
    }
    const res = await this.host.bridgeJson<{ ok?: boolean; error?: string }>(
      "POST",
      "/remove_character",
      {
        name: cleanName,
        ...(targetDrama ? { drama: targetDrama } : {}),
      },
      signal,
    );
    if (!res.ok) return { ok: false, error: res.error };
    if (res.data.ok === false) return { ok: false, error: res.data.error || "删除角色失败" };
    await this.clearProposalsForRemovedCharacter(cleanName, targetDrama);
    const listed = await this.listCharacters(targetDrama, signal).catch(() => null);
    if (listed?.bridgeOk) {
      this.syncCharactersIntoActiveSession(listed.characters, listed.drama);
    }
    return { ok: true };
  }

  async importCharacters(
    opts: {
      drama?: string;
      overwriteAvatar?: boolean;
      items: CinemaCharacterImportItem[];
    },
    signal?: AbortSignal,
  ): Promise<CinemaCharacterImportResult> {
    const targetDrama = this.host.resolveCurrentDramaName(opts.drama);
    if (!targetDrama) {
      return {
        ok: false,
        drama: "",
        imported: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        errors: [],
        characters: [],
        error: "暂未检测到视频窗口或剧名，请先打开视频窗口或先绑定剧名后再导入角色",
        status: 400,
      };
    }
    if (!Array.isArray(opts.items) || opts.items.length === 0) {
      return {
        ok: false,
        drama: targetDrama,
        imported: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        errors: [],
        characters: [],
        error: "待导入角色列表不能为空",
      };
    }
    const payloadItems = opts.items.slice(0, 30).map((it) => ({
      name: it.name.trim(),
      aliases: (it.aliases ?? "").trim(),
      visual_traits: (it.visualTraits ?? "").trim(),
      current_outfit: (it.currentOutfit ?? "").trim(),
      speech_relations: (it.speechRelations ?? "").trim(),
      ...(it.avatarBase64 ? { avatar_base64: it.avatarBase64 } : {}),
      ...(it.avatarMime ? { avatar_mime: it.avatarMime } : {}),
      avatar_source: it.avatarSource ?? "manual",
    }));
    const res = await this.host.bridgeJson<{
      ok?: boolean;
      error?: string;
      drama?: string;
      imported?: number;
      created?: number;
      updated?: number;
      skipped?: number;
      errors?: Array<{ index?: number; name?: string; error: string }>;
      characters?: Array<Record<string, unknown>>;
    }>(
      "POST",
      "/api/characters/import",
      undefined,
      signal,
      Math.max(this.host.getCinemaConfig().timeoutMs, 15_000),
      {
        ...(targetDrama ? { drama: targetDrama } : {}),
        overwrite_avatar: Boolean(opts.overwriteAvatar),
        items: payloadItems,
      },
    );
    if (!res.ok) {
      const errMsg =
        res.status === 404
          ? "当前进程内伴看引擎不支持批量导入角色接口（/api/characters/import）。"
          : res.error;
      return {
        ok: false,
        drama: targetDrama,
        imported: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        errors: [],
        characters: [],
        error: errMsg,
        ...(res.status !== undefined ? { status: res.status } : {}),
      };
    }
    if (res.data.ok === false) {
      return {
        ok: false,
        drama: res.data.drama || targetDrama,
        imported: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        errors: Array.isArray(res.data.errors) ? res.data.errors : [],
        characters: [],
        error: res.data.error || "批量导入角色失败",
      };
    }
    const resolvedDrama = (typeof res.data.drama === "string" && res.data.drama.trim()) || targetDrama;
    const characters = this.mapBridgeCharacters(res.data.characters, resolvedDrama);
    this.syncCharactersIntoActiveSession(characters, resolvedDrama);
    return {
      ok: true,
      drama: resolvedDrama,
      imported: Number(res.data.imported ?? 0),
      created: Number(res.data.created ?? 0),
      updated: Number(res.data.updated ?? 0),
      skipped: Number(res.data.skipped ?? 0),
      errors: Array.isArray(res.data.errors) ? res.data.errors : [],
      characters,
    };
  }

  async proxyCharacterAvatar(
    name: string,
    drama?: string,
    _signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    if (!this.host.hasBridgeConfigured()) return null;
    const cleanName = name.trim();
    if (!cleanName) return null;
    const targetDrama = this.host.resolveCurrentDramaName(drama);
    if (!targetDrama) return null;
    const params = new URLSearchParams({ name: cleanName, drama: targetDrama });
    const res = await this.host.readBridgeImage(`/api/avatar?${params.toString()}`);
    if (!res || res.bytes.byteLength === 0 || res.bytes.byteLength > DEFAULT_LLM_IMAGE_HARD_BYTES) {
      return null;
    }
    return res;
  }

  async getProposalPreviewImage(
    proposalId: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    const proposal = this.characterProposals.find((p) => p.id === proposalId);
    if (!proposal) return null;
    if (proposal.previewMediaHash && this.host.deps.media) {
      try {
        const asset = await this.host.deps.media.readForLlm(proposal.previewMediaHash);
        if (asset && !asset.expired && asset.mimeType.startsWith("image/")) {
          return {
            bytes: new Uint8Array(Buffer.from(asset.base64, "base64")),
            mimeType: asset.mimeType,
          };
        }
      } catch {
        // 媒体仓读取失败时回退向 cowatch 拉取
      }
    }
    if (proposal.previewId) {
      const fetched = await this.host.fetchBridgeImage(
        `/api/preview_avatar?id=${encodeURIComponent(proposal.previewId)}`,
        undefined,
        signal,
      );
      if (fetched) {
        return { bytes: fetched.bytes, mimeType: fetched.image.mimeType };
      }
    }
    if (proposal.kind === "rename" && proposal.oldName && proposal.hasExistingAvatar) {
      return this.proxyCharacterAvatar(proposal.oldName, proposal.drama, signal);
    }
    return null;
  }

  async decideProposal(
    proposalId: string,
    decision: CinemaProposalDecision,
    signal?: AbortSignal,
  ): Promise<
    | {
        ok: true;
        proposal: CinemaCharacterProposal;
        character?: Record<string, unknown>;
        proposals: CinemaCharacterProposal[];
      }
    | { ok: false; code: "NOT_FOUND" | "INVALID_ARGUMENT" | "BRIDGE_ERROR"; error: string }
  > {
    return this.proposalMutex.runExclusive(async () => {
      const idx = this.characterProposals.findIndex((p) => p.id === proposalId);
      if (idx < 0) {
        return { ok: false, code: "NOT_FOUND", error: "未找到对应的角色变更提案（可能已处理或已过期）" };
      }
      const proposal = this.characterProposals[idx]!;
      const removeById = () => {
        const curIdx = this.characterProposals.findIndex((p) => p.id === proposalId);
        if (curIdx >= 0) this.characterProposals.splice(curIdx, 1);
      };

      if (decision.action === "reject") {
        removeById();
        await this.discardBridgePreviewBestEffort(proposal.previewId);
        this.emitProposalsUpdated();
        return { ok: true, proposal, proposals: this.listProposals() };
      }

      const isEdit = decision.action === "edit_and_approve";
      const finalName = (isEdit && typeof decision.name === "string" ? decision.name : proposal.name).trim();
      if (!finalName) {
        return { ok: false, code: "INVALID_ARGUMENT", error: "角色名不能为空" };
      }
      const finalAliases =
        isEdit && typeof decision.aliases === "string" ? decision.aliases.trim() : proposal.aliases;
      const finalTraits =
        isEdit && typeof decision.visual_traits === "string"
          ? decision.visual_traits.trim()
          : proposal.visualTraits;
      const finalOutfit =
        isEdit && typeof decision.current_outfit === "string"
          ? decision.current_outfit.trim()
          : proposal.currentOutfit;
      const finalRelations =
        isEdit && typeof decision.speech_relations === "string"
          ? decision.speech_relations.trim()
          : proposal.speechRelations;

      if (proposal.kind === "rename" && proposal.oldName) {
        let characterOut: Record<string, unknown> | undefined;
        let renamedNow = false;
        if (proposal.oldName !== finalName) {
          const renameRes = await this.host.bridgeJson<{
            ok?: boolean;
            error?: string;
            character?: Record<string, unknown>;
          }>(
            "POST",
            "/rename_character",
            {
              old_name: proposal.oldName,
              new_name: finalName,
              ...(proposal.drama ? { drama: proposal.drama } : {}),
            },
            signal,
          );
          if (!renameRes.ok || renameRes.data.ok === false) {
            return {
              ok: false,
              code: "BRIDGE_ERROR",
              error: !renameRes.ok ? renameRes.error : renameRes.data.error || "重命名角色失败",
            };
          }
          characterOut = renameRes.data.character;
          renamedNow = true;
          // 已完成改名时同步更新提案原名，确保若后续备注补写失败可安全幂等重试而不重复 rename
          proposal.oldName = finalName;
          proposal.name = finalName;
        }

        if (
          isEdit &&
          (decision.aliases !== undefined ||
            decision.visual_traits !== undefined ||
            decision.current_outfit !== undefined ||
            decision.speech_relations !== undefined)
        ) {
          const patchRes = await this.host.bridgeJson<{
            ok?: boolean;
            error?: string;
            character?: Record<string, unknown>;
          }>("POST", "/api/characters/commit_crop", undefined, signal, undefined, {
            name: finalName,
            aliases: finalAliases,
            visual_traits: finalTraits,
            current_outfit: finalOutfit,
            speech_relations: finalRelations,
            preview_id: "",
            drama: proposal.drama,
            overwrite_text: true,
          });
          if (!patchRes.ok || patchRes.data.ok === false) {
            if (renamedNow) {
              this.emitProposalsUpdated();
            }
            const errDetail = !patchRes.ok ? patchRes.error : patchRes.data.error || "更新角色备注失败";
            return {
              ok: false,
              code: "BRIDGE_ERROR",
              error: renamedNow
                ? `已将角色改名为「${finalName}」，但补充备注写入失败（可再次点保存重试）：${errDetail}`
                : errDetail,
            };
          }
          if (patchRes.data.character) {
            characterOut = patchRes.data.character;
          }
        }

        removeById();
        this.emitProposalsUpdated();
        const listedAfterRename = await this.listCharacters(proposal.drama, signal).catch(() => null);
        if (listedAfterRename?.bridgeOk) {
          this.syncCharactersIntoActiveSession(listedAfterRename.characters, listedAfterRename.drama);
        }
        return { ok: true, proposal, character: characterOut, proposals: this.listProposals() };
      }

      const commitRes = await this.host.bridgeJson<{
        ok?: boolean;
        error?: string;
        character?: Record<string, unknown>;
      }>("POST", "/api/characters/commit_crop", undefined, signal, undefined, {
        name: finalName,
        aliases: finalAliases,
        visual_traits: finalTraits,
        current_outfit: finalOutfit,
        speech_relations: finalRelations,
        preview_id: proposal.previewId ?? "",
        drama: proposal.drama,
        avatar_source: "still",
        overwrite_text: isEdit,
      });
      if (!commitRes.ok || commitRes.data.ok === false) {
        return {
          ok: false,
          code: "BRIDGE_ERROR",
          error: !commitRes.ok ? commitRes.error : commitRes.data.error || "提交角色变更失败",
        };
      }

      removeById();
      this.emitProposalsUpdated();
      const listedAfterCommit = await this.listCharacters(proposal.drama, signal).catch(() => null);
      if (listedAfterCommit?.bridgeOk) {
        this.syncCharactersIntoActiveSession(listedAfterCommit.characters, listedAfterCommit.drama);
      }
      return {
        ok: true,
        proposal,
        character: commitRes.data.character,
        proposals: this.listProposals(),
      };
    });
  }
}
