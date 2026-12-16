import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const SEALED_HEADER = "PSYBER-SEALED-V1";
const SEALED_DOMAIN_SALT = "psyber-sealed-v1";
const DRAWER_ID_RE = /^[\p{Script=Han}a-zA-Z0-9_-]{1,80}$/u;

export interface DrawerManifest {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  sha256: string;
}

export interface DrawerEntryContent {
  id: string;
  title: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export function isValidDrawerId(id: string): boolean {
  return DRAWER_ID_RE.test(id);
}

/**
 * 基于 instanceId + 条目 id + 固定域分离盐派生的 SHA-256 计数器流式混淆（Spec 02 §2.1）：
 * 可逆、无额外密码、随 <dataDir> 无损跨机迁移，且磁盘绝不暴露明文中文。
 */
export function xorStreamObfuscate(
  bytes: Uint8Array,
  instanceId: string,
  entryId: string,
): Uint8Array {
  const out = new Uint8Array(bytes.length);
  const baseSeed = `${instanceId}:${entryId}:${SEALED_DOMAIN_SALT}`;
  let offset = 0;
  let counter = 0;
  while (offset < bytes.length) {
    const keystream = crypto
      .createHash("sha256")
      .update(`${baseSeed}:${counter}`)
      .digest();
    const take = Math.min(keystream.length, bytes.length - offset);
    for (let i = 0; i < take; i++) {
      out[offset + i] = bytes[offset + i]! ^ keystream[i]!;
    }
    offset += take;
    counter += 1;
  }
  return out;
}

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function encodeSealedFile(
  manifest: DrawerManifest,
  plaintext: string,
  instanceId: string,
): string {
  const plainBytes = Buffer.from(plaintext, "utf8");
  const obfuscated = xorStreamObfuscate(plainBytes, instanceId, manifest.id);
  const payloadB64 = Buffer.from(obfuscated).toString("base64");
  return `${SEALED_HEADER}\n${JSON.stringify(manifest)}\n${payloadB64}\n`;
}

export function parseManifestOnly(raw: string): DrawerManifest | null {
  const lines = raw.split(/\r?\n/);
  if (lines.length < 2 || lines[0]?.trim() !== SEALED_HEADER) {
    return null;
  }
  try {
    const parsed = JSON.parse(lines[1] ?? "") as Partial<DrawerManifest>;
    if (
      typeof parsed.id !== "string" ||
      typeof parsed.title !== "string" ||
      typeof parsed.createdAt !== "number" ||
      typeof parsed.updatedAt !== "number" ||
      typeof parsed.sha256 !== "string"
    ) {
      return null;
    }
    return {
      id: parsed.id,
      title: parsed.title,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      sha256: parsed.sha256,
    };
  } catch {
    return null;
  }
}

export function unsealFile(
  raw: string,
  instanceId: string,
): { manifest: DrawerManifest; content: string } {
  const lines = raw.split(/\r?\n/);
  const manifest = parseManifestOnly(raw);
  if (!manifest) {
    throw new Error("抽屉文件封装头损坏，无法识别");
  }
  const b64 = lines.slice(2).join("").trim();
  const cipherBytes = Buffer.from(b64, "base64");
  const plainBytes = xorStreamObfuscate(cipherBytes, instanceId, manifest.id);
  const content = Buffer.from(plainBytes).toString("utf8");
  const actualHash = sha256Hex(content);
  if (actualHash !== manifest.sha256) {
    throw new Error("抽屉文件完整性校验失败（sha256 不匹配）");
  }
  return { manifest, content };
}

/**
 * 读取并解封历史 private/*.sealed 文件（纯底层格式解封，零 memory/ 与 store/ 依赖，供 Spec 09 平滑迁移使用）。
 */
export async function readLegacySealedDrawerEntry(
  privateDir: string,
  id: string,
  instanceId: string,
): Promise<DrawerEntryContent | null> {
  const cleanId = id.trim();
  if (!isValidDrawerId(cleanId)) {
    throw new Error("非法抽屉条目 id");
  }
  let raw: string;
  try {
    raw = await fs.readFile(path.join(privateDir, `${cleanId}.sealed`), "utf8");
  } catch {
    return null;
  }
  const { manifest, content } = unsealFile(raw, instanceId);
  return {
    id: manifest.id,
    title: manifest.title,
    content,
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt,
  };
}
