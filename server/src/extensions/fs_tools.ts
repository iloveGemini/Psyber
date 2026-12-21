import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PsyberConfig } from "../core/config.ts";
import { detectSecrets } from "../core/redact.ts";
import { sliceTextByLines } from "../core/text.ts";
import type { DeskCardRecord, ToolExecutionContext, ToolRegistry } from "../tools/registry.ts";
import {
  buildBashPolicy,
  expandHomePath,
  findProtectedPathHit,
  isInsideAllowedDirs,
  isPathInside,
  resolveRealPathSafe,
  type BashPolicy,
} from "./bash.ts";
import {
  canActorMoveToDrawer,
  computeCapsuleState,
  isCapsuleConcealed,
  deriveMarkdownTitle,
  inferAuthor,
  inferContributors,
  parseSpaceMarkdown,
  prepareResidentDeskMarkdownWrite,
  preserveDeskCoauthorshipForResidentWrite,
  serializeSpaceMarkdown,
} from "./space/frontmatter.ts";
import type { SpaceService } from "./space/service.ts";

export const DEFAULT_FS_READ_LINES = 200;
export const MAX_FS_READ_LINES = 1_000;
export const MAX_FS_READ_CHARS = 16_000;
export const MAX_FS_READ_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_FS_WRITE_CHARS = 512 * 1024; // 512 KiB
const MAX_FS_LIST_ITEMS = 200;

export type FsSpace = "desk" | "private" | "host";

export interface RegisterFsToolsDeps {
  dataDir: string;
  getConfig: () => PsyberConfig;
  spaceService?: SpaceService;
}

type ResolvedFsTarget =
  | { ok: true; realPath: string; effectiveSpace: FsSpace; relPath?: string }
  | { ok: false; reason: string };

function normalizeSpaceArg(raw: unknown): FsSpace | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (raw === "desk" || raw === "private" || raw === "host") return raw;
  return null;
}

function normalizePosixRel(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
}

async function resolveSpaceScopedPath(
  rawPath: string,
  requestedSpace: FsSpace | null,
  policy: BashPolicy,
  privateDir: string,
): Promise<ResolvedFsTarget> {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, reason: "path 不能为空。" };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, reason: "路径包含非法空字符。" };
  }

  const expanded = expandHomePath(trimmed);
  const isAbsOrHome = path.isAbsolute(expanded) || trimmed === "~" || trimmed.startsWith("~/");

  // 决定生效空间：显式指定优先；未指定时绝对/~/ 走 host（保持兼容），相对路径默认 desk
  const effectiveSpace: FsSpace = requestedSpace ?? (isAbsOrHome ? "host" : "desk");

  if (effectiveSpace === "desk" || effectiveSpace === "private") {
    if (isAbsOrHome) {
      return {
        ok: false,
        reason: `space="${effectiveSpace}" 仅接受空间内相对路径；如需访问本机其他绝对路径，请传 space="host"。`,
      };
    }
    const norm = normalizePosixRel(trimmed);
    if (!norm) {
      return { ok: false, reason: "path 不能为空。" };
    }
    const lower = norm.toLowerCase();
    // 防路径混淆与硬拦截 user_drawer
    if (lower === "user_drawer" || lower.startsWith("user_drawer/")) {
      return {
        ok: false,
        reason: "已拦截对用户私密抽屉（user_drawer）的直接访问。请通过 drawer_list_user 与 drawer_request_access 礼貌征求同意。",
      };
    }
    if (effectiveSpace === "desk" && (lower === "private" || lower.startsWith("private/"))) {
      return {
        ok: false,
        reason: '检测到路径以 "private/" 开头但当前 space="desk"。为防误将私密内容写入共享书桌，操作私密抽屉请显式传 space="private" 并去掉 private/ 前缀。',
      };
    }
    if (effectiveSpace === "private" && (lower === "desk" || lower.startsWith("desk/"))) {
      return {
        ok: false,
        reason: '检测到路径以 "desk/" 开头但当前 space="private"。操作共享书桌请显式传 space="desk" 并去掉 desk/ 前缀。',
      };
    }
    const segs = norm.split("/");
    for (const seg of segs) {
      if (!seg || seg === "." || seg === ".." || seg === ".git") {
        return { ok: false, reason: `非法路径段：${seg}` };
      }
    }

    const rootDir = effectiveSpace === "desk" ? policy.deskDir : privateDir;
    await fs.mkdir(rootDir, { recursive: true });
    const realRoot = await resolveRealPathSafe(rootDir);
    const realPath = await resolveRealPathSafe(path.resolve(realRoot, norm));
    // 先检受保护敏感路径（含 desk 内符号链接绕过指向 private/memory/user_drawer 等）
    const hit = findProtectedPathHit(realPath, policy);
    if (hit && !(effectiveSpace === "private" && isPathInside(realPath, realRoot))) {
      return {
        ok: false,
        reason: `已拦截对受保护敏感路径的访问（${path.basename(hit)}）。`,
      };
    }
    if (!isPathInside(realPath, realRoot) || realPath === realRoot) {
      return { ok: false, reason: `目标路径越出 ${effectiveSpace}/ 空间边界。` };
    }
    const relFromRoot = path.relative(realRoot, realPath).replace(/\\/g, "/");
    return { ok: true, realPath, effectiveSpace, relPath: relFromRoot };
  }

  // host 空间（绝对路径或允许目录）
  const absPath = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(policy.deskDir, expanded);
  const realPath = await resolveRealPathSafe(absPath);

  const hit = findProtectedPathHit(realPath, policy);
  if (hit) {
    return {
      ok: false,
      reason: `已拦截对受保护敏感路径的访问（${path.basename(hit)}）。记忆仓请使用原生 5 记忆工具，自己的私密抽屉请使用 fs_* 并传 space="private"。`,
    };
  }
  const insideDesk = isPathInside(realPath, policy.deskDir) && realPath !== policy.deskDir;
  return {
    ok: true,
    realPath,
    effectiveSpace: insideDesk ? "desk" : "host",
    ...(insideDesk
      ? { relPath: path.relative(policy.deskDir, realPath).replace(/\\/g, "/") }
      : {}),
  };
}

async function atomicWriteLocalFile(realTarget: string, content: string): Promise<void> {
  try {
    const existing = await fs.stat(realTarget);
    if (existing.isDirectory()) {
      throw new Error(`目标是文件夹而非文件：${realTarget}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  const dir = path.dirname(realTarget);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.psyber-tmp-${crypto.randomUUID()}.tmp`);
  try {
    const fh = await fs.open(tmpPath, "w");
    try {
      await fh.writeFile(content, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, realTarget);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function previewText(text: string, maxChars = 160): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + 1);
  }
  return positions;
}

function offsetToLineNumber(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

async function ensureWriteAllowedTarget(
  rawPath: string,
  requestedSpace: FsSpace | null,
  policy: BashPolicy,
  privateDir: string,
): Promise<ResolvedFsTarget> {
  const resolved = await resolveSpaceScopedPath(rawPath, requestedSpace, policy, privateDir);
  if (!resolved.ok) return resolved;

  const homeDir = await resolveRealPathSafe(os.homedir());
  if (
    resolved.realPath === "/" ||
    resolved.realPath === homeDir ||
    resolved.realPath === policy.dataDir
  ) {
    return { ok: false, reason: `禁止直接覆写根目录、主目录或实例数据目录：${rawPath}` };
  }
  return resolved;
}

async function requestFsApproval(
  ctx: ToolExecutionContext,
  toolName: "fs_read" | "fs_write" | "fs_edit",
  summary: string,
  args: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; output: string }> {
  if (!ctx.requestApproval) {
    return {
      ok: false,
      output: `工具 "${toolName}" 操作超出免审目录需要用户确认审批，当前非交互轮次已保守拦截`,
    };
  }
  const res = await ctx.requestApproval({
    turnId: ctx.turnId,
    toolName,
    summary,
    arguments: args,
  });
  if (res.decision !== "allow") {
    return {
      ok: false,
      output: res.reason || `用户拒绝了本次 ${toolName} 操作`,
    };
  }
  return { ok: true };
}

async function inspectDeskFileCapsule(
  realPath: string,
  relPath: string | undefined,
  spaceService?: SpaceService,
): Promise<{ concealed: boolean; title: string; unlockAt?: string } | null> {
  if (path.extname(realPath).toLowerCase() !== ".md") return null;
  if (spaceService && relPath) {
    const info = await spaceService.inspectDeskCapsule(relPath);
    if (info) {
      return {
        concealed: info.concealed,
        title: info.title,
        unlockAt: info.unlockAt,
      };
    }
  }
  try {
    const raw = await fs.readFile(realPath, "utf8");
    const { frontmatter, body } = parseSpaceMarkdown(raw);
    const state = computeCapsuleState(frontmatter.unlock_at, frontmatter.unsealed_at, Date.now());
    return {
      concealed: isCapsuleConcealed(state),
      title: deriveMarkdownTitle(frontmatter, body, relPath ?? path.basename(realPath)),
      unlockAt: frontmatter.unlock_at,
    };
  } catch {
    return null;
  }
}

async function buildFallbackDeskCard(
  relPath: string,
  absPath: string,
  action: "created" | "updated" | "moved",
  spaceService?: SpaceService,
): Promise<DeskCardRecord> {
  if (spaceService) {
    const card = await spaceService.buildDeskCardFromPath(relPath, action);
    if (card) return card;
  }
  const isMarkdown = path.extname(relPath).toLowerCase() === ".md";
  let excerpt: string | undefined;
  if (isMarkdown) {
    try {
      const raw = await fs.readFile(absPath, "utf8");
      const clean = raw.replace(/^---[\s\S]*?---\r?\n/, "").replace(/\s+/g, " ").trim();
      excerpt = clean.length <= 120 ? clean : `${clean.slice(0, 120)}…`;
    } catch {
      // ignore
    }
  }
  return {
    path: relPath,
    title: path.basename(relPath, path.extname(relPath)) || path.basename(relPath),
    action,
    ...(excerpt ? { excerpt } : {}),
    isMarkdown,
  };
}

async function emitDeskMutationHooks(
  ctx: ToolExecutionContext,
  relPath: string,
  absPath: string,
  action: "created" | "updated" | "moved",
  spaceService?: SpaceService,
): Promise<void> {
  spaceService?.markDeskResidentUpdate(relPath, action);
  const card = await buildFallbackDeskCard(relPath, absPath, action, spaceService);
  ctx.deskCards ??= [];
  const existingIdx = ctx.deskCards.findIndex((c) => c.path === card.path);
  if (existingIdx >= 0) {
    ctx.deskCards[existingIdx] = card;
  } else {
    ctx.deskCards.push(card);
  }
  ctx.onDeskCard?.(card);
  ctx.onDeskUpdated?.({ action, path: relPath });
}

/**
 * 注册 Tier 3 空间与本机文件读写工具（fs_list / fs_read / fs_write / fs_edit / fs_move）：
 * - Spec 09 统一收拢共享书桌（space="desk"）与 Psyber 私密抽屉（space="private"），取消专用 drawer_read/drawer_write；
 * - 与 Tier 1 纯 memory/ 5 工具彻底隔离，不污染 Static Prefix Prompt Cache；
 * - 权限梯度：
 *   1. user_drawer/、memory/、credentials.json、~/.ssh 等敏感路径前置硬拦截；
 *   2. space="desk"（共享书桌）与 space="private"（Psyber 私密抽屉）内全部免审批，且防路径写串；
 *   3. space="host" 在允许目录内 fs_read 免审，写/改及目录外均走同步确认审批。
 */
export function registerFsTools(registry: ToolRegistry, deps: RegisterFsToolsDeps): void {
  const { dataDir, getConfig, spaceService } = deps;

  const loadPolicy = async (): Promise<{ policy: BashPolicy; privateDir: string }> => {
    const policy = await buildBashPolicy(dataDir, getConfig().bash);
    const privateDir = await resolveRealPathSafe(path.join(policy.dataDir, "private"));
    await Promise.all([
      fs.mkdir(policy.deskDir, { recursive: true }),
      fs.mkdir(privateDir, { recursive: true }),
    ]);
    return { policy, privateDir };
  };

  registry.register({
    name: "fs_list",
    tier: 3,
    security: "auto",
    description:
      '列出共享书桌（space="desk"，默认）或自己私密抽屉（space="private"）中的文件清单。不支持列出用户抽屉或本机其他目录。',
    tags: ["system", "fs", "file", "list", "desk", "drawer", "private", "书桌", "抽屉", "清单"],
    parameters: {
      type: "object",
      properties: {
        space: {
          type: "string",
          enum: ["desk", "private"],
          description: '目标空间："desk"（双方共享书桌，默认）或 "private"（仅你自己可见的私密抽屉）',
        },
        path: {
          type: "string",
          description: "可选：空间内子目录相对路径，省略则列出根目录",
        },
      },
    },
    execute: async (args) => {
      if (
        args.space !== undefined &&
        args.space !== null &&
        args.space !== "" &&
        args.space !== "desk" &&
        args.space !== "private"
      ) {
        return {
          ok: false,
          output: 'fs_list 仅支持 space="desk" 或 space="private"，不支持列出 user_drawer 或本机其他目录。',
        };
      }
      const spaceArg = args.space === "private" ? "private" : "desk";
      const subPathRaw = typeof args.path === "string" ? args.path.trim() : "";
      const { policy, privateDir } = await loadPolicy();
      const rootDir = spaceArg === "desk" ? policy.deskDir : privateDir;

      let scanRoot = rootDir;
      let prefix = "";
      if (subPathRaw) {
        const norm = normalizePosixRel(subPathRaw);
        const lower = norm.toLowerCase();
        if (norm.startsWith("/") || norm.startsWith("~") || /^[a-zA-Z]:/.test(norm)) {
          return { ok: false, output: "fs_list 的 path 仅支持空间内合法相对子目录。" };
        }
        if (lower === "user_drawer" || lower.startsWith("user_drawer/")) {
          return {
            ok: false,
            output: "已拦截对用户私密抽屉（user_drawer）的访问，请改用 drawer_list_user。",
          };
        }
        if (spaceArg === "desk" && (lower === "private" || lower.startsWith("private/"))) {
          return {
            ok: false,
            output: '检测到路径以 "private/" 开头但当前 space="desk"，查看自己抽屉请传 space="private"。',
          };
        }
        if (spaceArg === "private" && (lower === "desk" || lower.startsWith("desk/"))) {
          return {
            ok: false,
            output: '检测到路径以 "desk/" 开头但当前 space="private"，查看共享书桌请传 space="desk"。',
          };
        }
        const segs = norm.split("/");
        if (segs.some((s) => !s || s === "." || s === ".." || s === ".git")) {
          return { ok: false, output: "fs_list 的 path 包含非法路径段。" };
        }
        const candidate = await resolveRealPathSafe(path.resolve(rootDir, norm));
        if (!isPathInside(candidate, rootDir)) {
          return { ok: false, output: `目标目录越出 ${spaceArg}/ 边界。` };
        }
        scanRoot = candidate;
        prefix = norm;
      }

      const rows: string[] = [];
      const walk = async (curAbs: string, curRel: string, depth: number): Promise<void> => {
        if (depth > 4 || rows.length >= MAX_FS_LIST_ITEMS) return;
        let entries;
        try {
          entries = await fs.readdir(curAbs, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
          if (rows.length >= MAX_FS_LIST_ITEMS) break;
          if (e.name.startsWith(".")) continue;
          const rel = curRel ? `${curRel}/${e.name}` : e.name;
          const abs = path.join(curAbs, e.name);
          if (e.isDirectory()) {
            rows.push(`- ${rel}/ [dir]`);
            await walk(abs, rel, depth + 1);
          } else if (e.isFile()) {
            try {
              const st = await fs.stat(abs);
              rows.push(`- ${rel} (${st.size} B)`);
            } catch {
              rows.push(`- ${rel}`);
            }
          }
        }
      };

      await walk(scanRoot, prefix, 0);
      const label = spaceArg === "desk" ? "共享书桌 desk/" : "私密抽屉 private/";
      if (rows.length === 0) {
        return { ok: true, output: `${label} 目前还是空的。` };
      }
      return {
        ok: true,
        output: `【${label}】共 ${rows.length} 项${rows.length >= MAX_FS_LIST_ITEMS ? "（已达单次展示上限）" : ""}：\n${rows.join("\n")}`,
      };
    },
  });

  registry.register({
    name: "fs_read",
    tier: 1,
    security: "guarded",
    description:
      '读取文本文件（可选 offset 起始行号从 1 起、limit 最多行数默认 200）：space="desk"（默认共享书桌）、"private"（自己私密抽屉）、"host"（本机允许目录免审，其余需确认）。严禁读 memory/、user_drawer/ 及凭据。',
    tags: ["system", "fs", "file", "read", "desk", "drawer", "private", "本机", "文件", "读取", "书桌", "抽屉"],
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        space: { type: "string", enum: ["desk", "private", "host"] },
        offset: { type: "integer" },
        limit: { type: "integer" },
      },
      required: ["path"],
    },
    guard: async (args) => {
      const requestedSpace = normalizeSpaceArg(args.space);
      if (args.space !== undefined && !requestedSpace) {
        return { ok: false, reason: 'space 仅支持 "desk"、"private" 或 "host"。' };
      }
      const { policy, privateDir } = await loadPolicy();
      const res = await resolveSpaceScopedPath(String(args.path ?? ""), requestedSpace, policy, privateDir);
      return res.ok ? { ok: true } : { ok: false, reason: res.reason };
    },
    execute: async (args, ctx) => {
      const requestedSpace = normalizeSpaceArg(args.space);
      const { policy, privateDir } = await loadPolicy();
      const resolved = await resolveSpaceScopedPath(String(args.path ?? ""), requestedSpace, policy, privateDir);
      if (!resolved.ok) return { ok: false, output: resolved.reason };

      if (resolved.effectiveSpace === "host" && !isInsideAllowedDirs(resolved.realPath, policy)) {
        const approved = await requestFsApproval(
          ctx,
          "fs_read",
          `读取允许目录外的本机文件：${resolved.realPath}`,
          { path: resolved.realPath },
        );
        if (!approved.ok) return approved;
      }

      let st: Awaited<ReturnType<typeof fs.stat>>;
      try {
        st = await fs.stat(resolved.realPath);
      } catch {
        return { ok: false, output: `文件不存在：${resolved.relPath ?? resolved.realPath}` };
      }
      if (!st.isFile()) {
        return { ok: false, output: `目标不是普通文件：${resolved.relPath ?? resolved.realPath}` };
      }
      if (st.size > MAX_FS_READ_FILE_BYTES) {
        return {
          ok: false,
          output: `文件过大（${st.size} 字节，上限 ${MAX_FS_READ_FILE_BYTES} 字节），建议改用 bash 的 head/tail 分段查看。`,
        };
      }

      const rawBytes = await fs.readFile(resolved.realPath);
      const probeLen = Math.min(rawBytes.length, 4096);
      for (let i = 0; i < probeLen; i += 1) {
        if (rawBytes[i] === 0) {
          return { ok: false, output: `目标似乎是二进制文件，无法以文本方式读取：${resolved.relPath ?? resolved.realPath}` };
        }
      }

      if (resolved.effectiveSpace === "desk") {
        const capsule = await inspectDeskFileCapsule(resolved.realPath, resolved.relPath, spaceService);
        if (capsule?.concealed) {
          return {
            ok: true,
            output: `[时间胶囊封存中] 《${capsule.title}》（约定拆封日：${capsule.unlockAt ?? "未定"}），拆封火漆前暂不可读取正文。`,
          };
        }
      }

      const content = rawBytes.toString("utf8");
      const sliced = sliceTextByLines(content, {
        offset: typeof args.offset === "number" ? args.offset : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
        defaultLimitLines: DEFAULT_FS_READ_LINES,
        maxLimitLines: MAX_FS_READ_LINES,
        maxChars: MAX_FS_READ_CHARS,
      });
      return { ok: true, output: sliced.text };
    },
  });

  registry.register({
    name: "fs_write",
    tier: 1,
    security: "guarded",
    description:
      '新建或覆写文本文件：space="desk"（默认共享书桌，直出书桌卡；传 pinned=true 可直接粘成书桌顶部置顶便利贴，不弹窗打扰对方）、"private"（自己私密抽屉，手账脱敏）、"host"（需审批）。书桌与抽屉 .md 正文可直接写 ![说明](media:<hash>) 或 [image:media:<hash>] 图文混排。严禁写 memory/、user_drawer/ 与敏感目录。',
    tags: ["system", "fs", "file", "write", "desk", "drawer", "private", "sticky", "pinned", "本机", "文件", "写入", "书桌", "抽屉", "便利贴"],
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        space: { type: "string", enum: ["desk", "private", "host"] },
        pinned: {
          type: "boolean",
          description: '仅 space="desk" 的 .md 文件生效：设为 true 时粘到书桌顶部「置顶便利贴」区，对方路过即可瞥见',
        },
        kind: {
          type: "string",
          enum: ["note", "checklist"],
          description: '仅 space="desk" 的 .md 文件生效：note（默认随手记/便利贴）或 checklist（可勾选清单）',
        },
      },
      required: ["path", "content"],
    },
    guard: async (args) => {
      const requestedSpace = normalizeSpaceArg(args.space);
      if (args.space !== undefined && !requestedSpace) {
        return { ok: false, reason: 'space 仅支持 "desk"、"private" 或 "host"。' };
      }
      const content = typeof args.content === "string" ? args.content : "";
      if (content.length > MAX_FS_WRITE_CHARS) {
        return { ok: false, reason: `写入内容过长（超过 ${MAX_FS_WRITE_CHARS} 字符上限）。` };
      }
      const { policy, privateDir } = await loadPolicy();
      const res = await ensureWriteAllowedTarget(String(args.path ?? ""), requestedSpace, policy, privateDir);
      if (!res.ok) return { ok: false, reason: res.reason };
      if (res.effectiveSpace === "desk" || res.effectiveSpace === "private") {
        const hits = detectSecrets(content);
        if (hits.length > 0) {
          return {
            ok: false,
            reason: `内容疑似包含明文凭证（${hits.join("、")}），请移除敏感密钥后再写入。`,
          };
        }
      }
      return { ok: true };
    },
    execute: async (args, ctx) => {
      const requestedSpace = normalizeSpaceArg(args.space);
      const content = typeof args.content === "string" ? args.content : "";
      const { policy, privateDir } = await loadPolicy();
      const resolved = await ensureWriteAllowedTarget(String(args.path ?? ""), requestedSpace, policy, privateDir);
      if (!resolved.ok) return { ok: false, output: resolved.reason };

      if (resolved.effectiveSpace === "host") {
        const approved = await requestFsApproval(
          ctx,
          "fs_write",
          `写入本机文件：${resolved.realPath}（${content.length} 字符）`,
          {
            path: resolved.realPath,
            contentLength: content.length,
            contentPreview: previewText(content),
          },
        );
        if (!approved.ok) return approved;
      }

      let existed = false;
      let previousRaw: string | null = null;
      try {
        await fs.access(resolved.realPath);
        existed = true;
        if (
          resolved.effectiveSpace === "desk" &&
          path.extname(resolved.realPath).toLowerCase() === ".md"
        ) {
          previousRaw = await fs.readFile(resolved.realPath, "utf8");
        }
      } catch {
        existed = false;
      }

      if (existed && resolved.effectiveSpace === "desk") {
        const capsule = await inspectDeskFileCapsule(resolved.realPath, resolved.relPath, spaceService);
        if (capsule?.concealed) {
          return {
            ok: false,
            output: `《${capsule.title}》是尚未拆封的时间胶囊，拆封火漆前不能覆盖写入。`,
          };
        }
      }

      const requestedPinned = typeof args.pinned === "boolean" ? args.pinned : undefined;
      const requestedKind =
        args.kind === "note" || args.kind === "checklist" ? args.kind : undefined;
      const isDeskMd =
        resolved.effectiveSpace === "desk" &&
        path.extname(resolved.realPath).toLowerCase() === ".md";
      const prepared = isDeskMd
        ? prepareResidentDeskMarkdownWrite(previousRaw, content, {
            pinned: requestedPinned,
            kind: requestedKind,
            nowIso: new Date().toISOString(),
          })
        : { content, pinned: false };
      const contentToWrite = prepared.content;

      try {
        await atomicWriteLocalFile(resolved.realPath, contentToWrite);
        if (resolved.effectiveSpace === "desk" && resolved.relPath) {
          await emitDeskMutationHooks(
            ctx,
            resolved.relPath,
            resolved.realPath,
            existed ? "updated" : "created",
            spaceService,
          );
          if (prepared.pinned) {
            return {
              ok: true,
              output: `已粘到【共享书桌置顶便利贴 desk/】${resolved.relPath}（${content.length} 字符；对方路过书桌顶部就能直接瞥见并回粘，不弹窗打扰）。`,
            };
          }
          return {
            ok: true,
            output: `已写入【共享书桌 desk/】${resolved.relPath}（${content.length} 字符；对方可直接看到，并在聊天流生成书桌卡）。`,
          };
        }
        if (resolved.effectiveSpace === "private" && resolved.relPath) {
          ctx.onDrawerUpdated?.({ scope: "resident", id: resolved.relPath });
          return {
            ok: true,
            output: `已写入【私密抽屉 private/】${resolved.relPath}（${content.length} 字符；仅你自己可见，聊天手账已脱敏）。`,
          };
        }
        return { ok: true, output: `已写入本机文件：${resolved.realPath}（${content.length} 字符）` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, output: `写入失败：${msg}` };
      }
    },
  });

  registry.register({
    name: "fs_edit",
    tier: 1,
    security: "guarded",
    description:
      '局部精确替换文本文件中的唯一片段：space="desk"（默认共享书桌）/"private"（私密抽屉）免审；"host" 需审批。严禁改 memory/、user_drawer/ 与敏感目录。',
    tags: ["system", "fs", "file", "edit", "desk", "drawer", "private", "本机", "文件", "编辑", "书桌", "抽屉"],
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        space: { type: "string", enum: ["desk", "private", "host"] },
      },
      required: ["path", "old_string", "new_string"],
    },
    guard: async (args) => {
      const requestedSpace = normalizeSpaceArg(args.space);
      if (args.space !== undefined && !requestedSpace) {
        return { ok: false, reason: 'space 仅支持 "desk"、"private" 或 "host"。' };
      }
      const oldString = typeof args.old_string === "string" ? args.old_string : "";
      if (!oldString) {
        return { ok: false, reason: "old_string 不能为空。" };
      }
      const { policy, privateDir } = await loadPolicy();
      const res = await ensureWriteAllowedTarget(String(args.path ?? ""), requestedSpace, policy, privateDir);
      return res.ok ? { ok: true } : { ok: false, reason: res.reason };
    },
    execute: async (args, ctx) => {
      const requestedSpace = normalizeSpaceArg(args.space);
      const oldString = String(args.old_string ?? "");
      const newString = String(args.new_string ?? "");
      const { policy, privateDir } = await loadPolicy();
      const resolved = await ensureWriteAllowedTarget(String(args.path ?? ""), requestedSpace, policy, privateDir);
      if (!resolved.ok) return { ok: false, output: resolved.reason };

      if (resolved.effectiveSpace === "host") {
        const approved = await requestFsApproval(
          ctx,
          "fs_edit",
          `修改本机文件：${resolved.realPath}`,
          {
            path: resolved.realPath,
            oldPreview: previewText(oldString),
            newPreview: previewText(newString),
          },
        );
        if (!approved.ok) return approved;
      }

      let st: Awaited<ReturnType<typeof fs.stat>>;
      try {
        st = await fs.stat(resolved.realPath);
      } catch {
        return { ok: false, output: `文件不存在，无法编辑：${resolved.relPath ?? resolved.realPath}` };
      }
      if (!st.isFile()) {
        return { ok: false, output: `目标不是普通文件，无法编辑：${resolved.relPath ?? resolved.realPath}` };
      }
      if (st.size > MAX_FS_READ_FILE_BYTES) {
        return {
          ok: false,
          output: `文件过大（${st.size} 字节，上限 ${MAX_FS_READ_FILE_BYTES} 字节），不适合直接局部编辑。`,
        };
      }

      const rawBytes = await fs.readFile(resolved.realPath);
      const probeLen = Math.min(rawBytes.length, 4096);
      for (let i = 0; i < probeLen; i += 1) {
        if (rawBytes[i] === 0) {
          return { ok: false, output: `目标似乎是二进制文件，无法以文本方式编辑：${resolved.relPath ?? resolved.realPath}` };
        }
      }
      if (resolved.effectiveSpace === "desk") {
        const capsule = await inspectDeskFileCapsule(resolved.realPath, resolved.relPath, spaceService);
        if (capsule?.concealed) {
          return {
            ok: false,
            output: `《${capsule.title}》是尚未拆封的时间胶囊，拆封火漆前不能编辑正文。`,
          };
        }
      }

      const original = rawBytes.toString("utf8");

      const positions = findAllOccurrences(original, oldString);
      if (positions.length === 0) {
        return {
          ok: false,
          output: `未在 ${resolved.relPath ?? resolved.realPath} 中找到目标片段，请先用 fs_read 确认原文后再编辑。`,
        };
      }
      if (positions.length > 1) {
        const lines = positions.map((p) => offsetToLineNumber(original, p)).join("、");
        return {
          ok: false,
          output: `old_string 在第 ${lines} 行共出现 ${positions.length} 次，请扩大前后文使其唯一。`,
        };
      }

      const start = positions[0]!;
      const rawUpdated =
        original.slice(0, start) + newString + original.slice(start + oldString.length);
      const updated =
        resolved.effectiveSpace === "desk" &&
        path.extname(resolved.realPath).toLowerCase() === ".md"
          ? preserveDeskCoauthorshipForResidentWrite(original, rawUpdated)
          : rawUpdated;
      if (updated.length > MAX_FS_WRITE_CHARS) {
        return { ok: false, output: `编辑后文件超过 ${MAX_FS_WRITE_CHARS} 字符上限。` };
      }
      if (resolved.effectiveSpace === "desk" || resolved.effectiveSpace === "private") {
        const hits = detectSecrets(updated);
        if (hits.length > 0) {
          return {
            ok: false,
            output: `编辑后内容疑似包含明文凭证（${hits.join("、")}），已拒绝保存。`,
          };
        }
      }

      try {
        await atomicWriteLocalFile(resolved.realPath, updated);
        if (resolved.effectiveSpace === "desk" && resolved.relPath) {
          await emitDeskMutationHooks(
            ctx,
            resolved.relPath,
            resolved.realPath,
            "updated",
            spaceService,
          );
          return {
            ok: true,
            output: `已更新【共享书桌 desk/】${resolved.relPath}（对方可直接看到，并在聊天流生成书桌卡）。`,
          };
        }
        if (resolved.effectiveSpace === "private" && resolved.relPath) {
          ctx.onDrawerUpdated?.({ scope: "resident", id: resolved.relPath });
          return {
            ok: true,
            output: `已更新【私密抽屉 private/】${resolved.relPath}（仅你自己可见）。`,
          };
        }
        return { ok: true, output: `已更新本机文件：${resolved.realPath}` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, output: `保存编辑失败：${msg}` };
      }
    },
  });

  registry.register({
    name: "fs_move",
    tier: 3,
    security: "guarded",
    description:
      '在共享书桌（"desk"）与自己私密抽屉（"private"）之间移动或重命名文件。把 private 文件移到 desk 即永久共享并在聊天直出书桌卡；移回 private 仅允许收回自己单独所有且对方未参与编辑的文件（对方创建或双方共创的文件禁止单方面收回抽屉）。严禁触碰 host / user_drawer / memory。',
    tags: ["system", "fs", "file", "move", "desk", "drawer", "private", "移动", "书桌", "抽屉"],
    parameters: {
      type: "object",
      properties: {
        from_space: { type: "string", enum: ["desk", "private"], description: "来源空间" },
        from_path: { type: "string", description: "来源空间内相对路径" },
        to_space: { type: "string", enum: ["desk", "private"], description: "目标空间" },
        to_path: { type: "string", description: "目标空间内相对路径" },
        overwrite: { type: "boolean", description: "目标已存在时是否覆盖（默认 false）" },
      },
      required: ["from_space", "from_path", "to_space", "to_path"],
    },
    guard: async (args) => {
      const fromSpace = args.from_space === "desk" || args.from_space === "private" ? args.from_space : null;
      const toSpace = args.to_space === "desk" || args.to_space === "private" ? args.to_space : null;
      if (!fromSpace || !toSpace) {
        return { ok: false, reason: 'from_space 与 to_space 仅允许 "desk" 或 "private"。' };
      }
      const { policy, privateDir } = await loadPolicy();
      const src = await resolveSpaceScopedPath(String(args.from_path ?? ""), fromSpace, policy, privateDir);
      if (!src.ok) return { ok: false, reason: src.reason };
      const dst = await resolveSpaceScopedPath(String(args.to_path ?? ""), toSpace, policy, privateDir);
      if (!dst.ok) return { ok: false, reason: dst.reason };
      return { ok: true };
    },
    execute: async (args, ctx) => {
      const fromSpace = args.from_space as "desk" | "private";
      const toSpace = args.to_space as "desk" | "private";
      const overwrite = args.overwrite === true;
      const { policy, privateDir } = await loadPolicy();
      const src = await resolveSpaceScopedPath(String(args.from_path ?? ""), fromSpace, policy, privateDir);
      if (!src.ok || !src.relPath) return { ok: false, output: src.ok ? "源路径无效" : src.reason };
      const dst = await resolveSpaceScopedPath(String(args.to_path ?? ""), toSpace, policy, privateDir);
      if (!dst.ok || !dst.relPath) return { ok: false, output: dst.ok ? "目标路径无效" : dst.reason };

      try {
        const st = await fs.stat(src.realPath);
        if (!st.isFile()) return { ok: false, output: `源路径不是普通文件：${fromSpace}/${src.relPath}` };
      } catch {
        return { ok: false, output: `源文件不存在：${fromSpace}/${src.relPath}` };
      }

      // Spec 09 对称归属守卫：desk -> private 仅允许收回 Psyber 单独所有且用户未参与编辑的文件
      if (
        fromSpace === "desk" &&
        toSpace === "private" &&
        path.extname(src.realPath).toLowerCase() === ".md"
      ) {
        const raw = await fs.readFile(src.realPath, "utf8");
        const { frontmatter, body } = parseSpaceMarkdown(raw);
        const author = inferAuthor(frontmatter, "resident");
        const contributors = inferContributors(frontmatter, author);
        if (!canActorMoveToDrawer(author, contributors, "resident")) {
          const title = deriveMarkdownTitle(frontmatter, body, src.relPath);
          const coauthored = contributors.includes("user") && contributors.includes("resident");
          return {
            ok: false,
            output: coauthored
              ? `《${title}》是你们共同编辑过的共创文件，不能单方面收进你的私密抽屉。`
              : `《${title}》是对方放上书桌的文件，不能收进你的私密抽屉。`,
          };
        }
      }

      if (!overwrite) {
        try {
          await fs.access(dst.realPath);
          return {
            ok: false,
            output: `目标文件已存在：${toSpace}/${dst.relPath}（如需覆写请传 overwrite: true）。`,
          };
        } catch {
          // ok
        }
      }

      try {
        await fs.mkdir(path.dirname(dst.realPath), { recursive: true });
        if (
          fromSpace === "private" &&
          toSpace === "desk" &&
          path.extname(dst.realPath).toLowerCase() === ".md"
        ) {
          const raw = await fs.readFile(src.realPath, "utf8");
          const { frontmatter, body } = parseSpaceMarkdown(raw);
          const nextFm = {
            ...frontmatter,
            author: frontmatter.author ?? ("resident" as const),
            hidden: undefined,
          };
          const outContent =
            frontmatter.hidden !== undefined || Object.keys(frontmatter).length > 0
              ? serializeSpaceMarkdown(nextFm, body)
              : raw;
          await atomicWriteLocalFile(dst.realPath, outContent);
          if (src.realPath !== dst.realPath) {
            await fs.unlink(src.realPath);
          }
        } else {
          await fs.rename(src.realPath, dst.realPath);
        }
        if (fromSpace === "desk" && (toSpace !== "desk" || src.relPath !== dst.relPath)) {
          spaceService?.markDeskUserSeen(src.relPath);
        }
        if (toSpace === "desk") {
          await emitDeskMutationHooks(ctx, dst.relPath, dst.realPath, "moved", spaceService);
        } else {
          ctx.onDrawerUpdated?.({ scope: "resident", id: dst.relPath });
        }
        if (fromSpace === "desk" && toSpace === "private") {
          ctx.onDeskUpdated?.({ action: "moved_out", path: src.relPath });
        } else if (fromSpace === "private" && toSpace === "desk") {
          ctx.onDrawerUpdated?.({ scope: "resident" });
        }
        return {
          ok: true,
          output:
            toSpace === "desk"
              ? `已将文件移至【共享书桌 desk/】${dst.relPath}（永久共享，聊天流已生成书桌卡）。`
              : `已将文件移至【私密抽屉 private/】${dst.relPath}（仅你自己可见）。`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, output: `移动文件失败：${msg}` };
      }
    },
  });
}
