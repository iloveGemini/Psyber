import fs from "node:fs/promises";
import path from "node:path";

/** 官方 OAuth 持久化凭证（仅存 0600 权限的 credentials.json，绝不写入 config.json 或日志） */
export interface StoredOAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  [key: string]: unknown;
}

export interface StoredCredentials {
  /** 各 Provider 的 BYOK API Key（按 provider 键名索引，仅存 0600 权限的 credentials.json） */
  apiKeys: Record<string, string>;
  /** 官方 OAuth 授权凭证（按 provider 键名索引，如 openai / openrouter） */
  oauth?: Record<string, StoredOAuthCredential>;
  /** 本实例用于 OpenAI Sign in with ChatGPT 的稳定设备 UUID（urn:uuid:<id>） */
  oauthDeviceId?: string;
  /** 通用 Webhook 等离线通道引用的 Bearer Token（按 credentialKey 索引） */
  channelTokens: Record<string, string>;
  /** 外部 MCP 服务器通过 ${cred:<key>} 引用的敏感密钥（仅存 0600 权限的 credentials.json） */
  mcpSecrets?: Record<string, string>;
  /** 可选网易云音乐 Cookie（仅存 0600 权限的 credentials.json，绝不进 config.json 或日志） */
  neteaseCookie?: string;
  /** 可选 TMDB API Key 或 v4 Read Access Token（架子影视建档用；仅存 0600 credentials.json） */
  tmdbApiKey?: string;
  /** 可选 Tavily API Key（内置原生 web_search 联网搜索用；仅存 0600 credentials.json，绝不进 config.json 或日志） */
  tavilyApiKey?: string;
  /** 可选 Windy Webcams API Key（内置 world_webcam 看风景用；仅存 0600 credentials.json，绝不进 config.json 或日志） */
  windyApiKey?: string;
  /** 可选自动云端备份与导入导出加密口令（仅存 0600 credentials.json，绝不进 config.json、日志或快照包） */
  backupPassphrase?: string;
  /** 可选 OpenList 只读片库永久 API Token（仅存 0600 credentials.json，绝不进 config.json 或日志） */
  openlistToken?: string;
  /** 可选 OpenList 只读片库账号密码（仅存 0600 credentials.json，绝不进 config.json 或日志） */
  openlistPassword?: string;
}

const EMPTY_CREDENTIALS: StoredCredentials = {
  apiKeys: {},
  oauth: {},
  channelTokens: {},
  mcpSecrets: {},
};

function sanitizeOAuthMap(raw: unknown): Record<string, StoredOAuthCredential> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, StoredOAuthCredential> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    if (
      rec.type === "oauth" &&
      typeof rec.access === "string" &&
      rec.access.length > 0 &&
      typeof rec.refresh === "string" &&
      typeof rec.expires === "number" &&
      Number.isFinite(rec.expires)
    ) {
      out[key] = { ...rec } as StoredOAuthCredential;
    }
  }
  return out;
}

/**
 * 读取 <dataDir>/credentials.json；不存在时返回空凭证对象。
 */
export async function loadCredentials(dataDir: string): Promise<StoredCredentials> {
  const credPath = path.join(dataDir, "credentials.json");
  try {
    const raw = await fs.readFile(credPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoredCredentials>;
    const oauthDeviceId =
      typeof parsed.oauthDeviceId === "string" && parsed.oauthDeviceId.trim()
        ? parsed.oauthDeviceId.trim()
        : undefined;
    const neteaseCookie =
      typeof parsed.neteaseCookie === "string" && parsed.neteaseCookie.trim()
        ? parsed.neteaseCookie.trim()
        : undefined;
    const tmdbApiKey =
      typeof parsed.tmdbApiKey === "string" && parsed.tmdbApiKey.trim()
        ? parsed.tmdbApiKey.trim()
        : undefined;
    const tavilyApiKey =
      typeof parsed.tavilyApiKey === "string" && parsed.tavilyApiKey.trim()
        ? parsed.tavilyApiKey.trim()
        : undefined;
    const windyApiKey =
      typeof parsed.windyApiKey === "string" && parsed.windyApiKey.trim()
        ? parsed.windyApiKey.trim()
        : undefined;
    const backupPassphrase =
      typeof parsed.backupPassphrase === "string" && parsed.backupPassphrase.trim().length > 0
        ? parsed.backupPassphrase
        : undefined;
    const openlistToken =
      typeof parsed.openlistToken === "string" && parsed.openlistToken.trim().length > 0
        ? parsed.openlistToken.trim()
        : undefined;
    const openlistPassword =
      typeof parsed.openlistPassword === "string" && parsed.openlistPassword.length > 0
        ? parsed.openlistPassword
        : undefined;
    return {
      apiKeys: parsed.apiKeys && typeof parsed.apiKeys === "object" ? { ...parsed.apiKeys } : {},
      ...(tmdbApiKey ? { tmdbApiKey } : {}),
      ...(tavilyApiKey ? { tavilyApiKey } : {}),
      ...(windyApiKey ? { windyApiKey } : {}),
      ...(backupPassphrase ? { backupPassphrase } : {}),
      ...(openlistToken ? { openlistToken } : {}),
      ...(openlistPassword ? { openlistPassword } : {}),
      oauth: sanitizeOAuthMap(parsed.oauth),
      ...(oauthDeviceId ? { oauthDeviceId } : {}),
      ...(neteaseCookie ? { neteaseCookie } : {}),
      channelTokens:
        parsed.channelTokens && typeof parsed.channelTokens === "object"
          ? { ...parsed.channelTokens }
          : {},
      mcpSecrets:
        parsed.mcpSecrets && typeof parsed.mcpSecrets === "object"
          ? { ...parsed.mcpSecrets }
          : {},
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { apiKeys: {}, oauth: {}, channelTokens: {}, mcpSecrets: {} };
    }
    throw new Error(`无法读取凭证文件 ${credPath}: ${(err as Error).message}`);
  }
}

/**
 * 原子写入 <dataDir>/credentials.json 并强制权限为 0600（仅当前系统用户可读可写）。
 */
export async function saveCredentials(dataDir: string, creds: StoredCredentials): Promise<void> {
  const targetPath = path.join(dataDir, "credentials.json");
  const tmpDir = path.join(dataDir, ".tmp");
  await fs.mkdir(tmpDir, { recursive: true });
  const tmpPath = path.join(tmpDir, `cred.${crypto.randomUUID()}.tmp`);
  const payload: Record<string, unknown> = {
    apiKeys: creds.apiKeys ?? EMPTY_CREDENTIALS.apiKeys,
    channelTokens: creds.channelTokens ?? EMPTY_CREDENTIALS.channelTokens,
    mcpSecrets: creds.mcpSecrets ?? EMPTY_CREDENTIALS.mcpSecrets,
  };
  const oauth = sanitizeOAuthMap(creds.oauth);
  if (Object.keys(oauth).length > 0) {
    payload.oauth = oauth;
  }
  if (typeof creds.oauthDeviceId === "string" && creds.oauthDeviceId.trim()) {
    payload.oauthDeviceId = creds.oauthDeviceId.trim();
  }
  if (typeof creds.neteaseCookie === "string" && creds.neteaseCookie.trim()) {
    payload.neteaseCookie = creds.neteaseCookie.trim();
  }
  if (typeof creds.tmdbApiKey === "string" && creds.tmdbApiKey.trim()) {
    payload.tmdbApiKey = creds.tmdbApiKey.trim();
  }
  if (typeof creds.tavilyApiKey === "string" && creds.tavilyApiKey.trim()) {
    payload.tavilyApiKey = creds.tavilyApiKey.trim();
  }
  if (typeof creds.windyApiKey === "string" && creds.windyApiKey.trim()) {
    payload.windyApiKey = creds.windyApiKey.trim();
  }
  if (typeof creds.backupPassphrase === "string" && creds.backupPassphrase.trim().length > 0) {
    payload.backupPassphrase = creds.backupPassphrase;
  }
  if (typeof creds.openlistToken === "string" && creds.openlistToken.trim().length > 0) {
    payload.openlistToken = creds.openlistToken.trim();
  }
  if (typeof creds.openlistPassword === "string" && creds.openlistPassword.length > 0) {
    payload.openlistPassword = creds.openlistPassword;
  }
  const content = JSON.stringify(payload, null, 2) + "\n";

  const fh = await fs.open(tmpPath, "w", 0o600);
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmpPath, targetPath);
  await fs.chmod(targetPath, 0o600);
}
