export interface Env {
  DB: D1Database;
  GDRIVE_CLIENT_ID: string;
  GDRIVE_CLIENT_SECRET: string;
  GDRIVE_REFRESH_TOKEN: string;
  GDRIVE_ROOT_FOLDER_ID: string;
  S3_ACCESS_KEYS: string;
  UI_SESSION_SECRET: string;
  UI_PASSWORD_HASH?: string;
  MAX_CHUNKS_PER_GET?: string;
  S3_REGION?: string;
  GDRIVE_API_BASE?: string;
  GDRIVE_TOKEN_URL?: string;
}

export interface AppConfig {
  gdriveClientId: string;
  gdriveClientSecret: string;
  gdriveRefreshToken: string;
  gdriveRootFolderId: string;
  gdriveApiBase: string;
  gdriveTokenUrl: string;
  s3AccessKeys: Record<string, string>;
  uiSessionSecret: string;
  uiPasswordHash: string | null;
  maxChunksPerGet: number;
  s3Region: string;
}

function requireNonEmpty(value: string | undefined, name: string): string {
  if (!value || value.trim() === "") {
    throw new Error(`Missing required configuration: ${name}`);
  }
  return value.trim();
}

function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

export function parseConfig(env: Env): AppConfig {
  const rawKeys = requireNonEmpty(env.S3_ACCESS_KEYS, "S3_ACCESS_KEYS");
  let parsedKeys: unknown;
  try {
    parsedKeys = JSON.parse(rawKeys);
  } catch {
    throw new Error("S3_ACCESS_KEYS must be valid JSON");
  }
  if (!parsedKeys || typeof parsedKeys !== "object" || Array.isArray(parsedKeys)) {
    throw new Error("S3_ACCESS_KEYS must be a JSON object of { accessKeyId: secretAccessKey }");
  }
  const s3AccessKeys: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsedKeys)) {
    if (typeof v !== "string" || k.trim() === "" || v.trim() === "") {
      throw new Error(`Invalid entry in S3_ACCESS_KEYS for key ${k}`);
    }
    s3AccessKeys[k] = v;
  }
  if (Object.keys(s3AccessKeys).length === 0) {
    throw new Error("S3_ACCESS_KEYS must contain at least one key pair");
  }

  const maxChunksRaw = env.MAX_CHUNKS_PER_GET?.trim() || "45";
  const maxChunksPerGet = Number.parseInt(maxChunksRaw, 10);
  if (!Number.isFinite(maxChunksPerGet) || maxChunksPerGet < 1) {
    throw new Error(`Invalid MAX_CHUNKS_PER_GET: ${maxChunksRaw}`);
  }

  const uiPasswordHash = env.UI_PASSWORD_HASH?.trim().toLowerCase() || null;
  if (uiPasswordHash && !/^[0-9a-f]{64}$/.test(uiPasswordHash)) {
    throw new Error("UI_PASSWORD_HASH must be a 64-char lowercase hex SHA-256 digest");
  }

  return {
    gdriveClientId: requireNonEmpty(env.GDRIVE_CLIENT_ID, "GDRIVE_CLIENT_ID"),
    gdriveClientSecret: requireNonEmpty(env.GDRIVE_CLIENT_SECRET, "GDRIVE_CLIENT_SECRET"),
    gdriveRefreshToken: requireNonEmpty(env.GDRIVE_REFRESH_TOKEN, "GDRIVE_REFRESH_TOKEN"),
    gdriveRootFolderId: requireNonEmpty(env.GDRIVE_ROOT_FOLDER_ID, "GDRIVE_ROOT_FOLDER_ID"),
    gdriveApiBase: stripTrailingSlash(env.GDRIVE_API_BASE?.trim() || "https://www.googleapis.com"),
    gdriveTokenUrl: env.GDRIVE_TOKEN_URL?.trim() || "https://oauth2.googleapis.com/token",
    s3AccessKeys,
    uiSessionSecret: requireNonEmpty(env.UI_SESSION_SECRET, "UI_SESSION_SECRET"),
    uiPasswordHash,
    maxChunksPerGet,
    s3Region: env.S3_REGION?.trim() || "us-east-1",
  };
}
