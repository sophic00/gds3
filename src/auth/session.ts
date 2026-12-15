import type { AppConfig } from "../env.js";
import {
  base64UrlDecode,
  base64UrlEncode,
  hmacSha256,
  sha256Hex,
  timingSafeEqualBytes,
  timingSafeEqualStrings,
} from "../util/crypto.js";

export const SESSION_COOKIE_NAME = "gds3_session";
export const SESSION_TTL_SEC = 24 * 60 * 60;

export interface SessionPayload {
  sub: string;
  accessKeyId?: string;
  exp: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function formatSessionCookie(value: string, maxAge: number, isHttps: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/_ui",
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export async function createSessionCookie(
  payload: Omit<SessionPayload, "exp">,
  secret: string,
  isHttps: boolean,
  nowMs = Date.now(),
): Promise<string> {
  const fullPayload: SessionPayload = {
    ...payload,
    exp: Math.floor(nowMs / 1000) + SESSION_TTL_SEC,
  };
  const bodyB64 = base64UrlEncode(encoder.encode(JSON.stringify(fullPayload)));
  const sig = await hmacSha256(secret, bodyB64);
  return formatSessionCookie(`${bodyB64}.${base64UrlEncode(sig)}`, SESSION_TTL_SEC, isHttps);
}

export function clearSessionCookie(isHttps: boolean): string {
  return formatSessionCookie("", 0, isHttps);
}

function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const raw of cookieHeader.split(";")) {
    const eq = raw.indexOf("=");
    if (eq === -1) continue;
    const k = raw.slice(0, eq).trim();
    if (k === name) {
      return raw.slice(eq + 1).trim();
    }
  }
  return null;
}

export async function verifySessionCookie(
  cookieHeader: string | null,
  secret: string,
  nowMs = Date.now(),
): Promise<SessionPayload | null> {
  const token = parseCookieValue(cookieHeader, SESSION_COOKIE_NAME);
  if (!token) return null;

  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;

  const bodyB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const providedSig = base64UrlDecode(sigB64);
  if (!providedSig) return null;

  const expectedSig = await hmacSha256(secret, bodyB64);
  if (!timingSafeEqualBytes(providedSig, expectedSig)) {
    return null;
  }

  const payloadBytes = base64UrlDecode(bodyB64);
  if (!payloadBytes) return null;
  try {
    const parsed = JSON.parse(decoder.decode(payloadBytes)) as SessionPayload;
    if (
      !parsed ||
      typeof parsed.sub !== "string" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= Math.floor(nowMs / 1000)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function verifyUiCredentials(
  body: {
    password?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
  },
  config: AppConfig,
): Promise<{ ok: true; sub: string; accessKeyId?: string } | { ok: false }> {
  if (typeof body.accessKeyId === "string" && typeof body.secretAccessKey === "string") {
    const accessKeyId = body.accessKeyId.trim();
    const expectedSecret = config.s3AccessKeys[accessKeyId];
    if (expectedSecret && timingSafeEqualStrings(body.secretAccessKey, expectedSecret)) {
      return { ok: true, sub: `key:${accessKeyId}`, accessKeyId };
    }
    return { ok: false };
  }

  if (typeof body.password === "string" && config.uiPasswordHash) {
    const digest = await sha256Hex(body.password);
    if (timingSafeEqualStrings(digest, config.uiPasswordHash)) {
      return { ok: true, sub: "admin" };
    }
  }

  return { ok: false };
}
