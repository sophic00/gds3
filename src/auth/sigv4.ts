import {
  hmacSha256,
  hmacSha256Hex,
  sha256Hex,
  timingSafeEqualStrings,
} from "../util/crypto.js";

const MAX_CLOCK_SKEW_MS = 15 * 60 * 1000;
const MAX_PRESIGN_EXPIRES_SEC = 7 * 24 * 60 * 60;

export type SigV4Result =
  | {
      ok: true;
      accessKeyId: string;
      payloadHash: string;
      isPresigned: boolean;
      region: string;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
    };

export function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function safeDecodeURIComponent(str: string): string {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

export function canonicalizePath(pathname: string): string {
  if (!pathname || pathname === "/") {
    return "/";
  }
  const segments = pathname.split("/");
  return segments.map((seg) => encodeRfc3986(safeDecodeURIComponent(seg))).join("/");
}

export function canonicalizeQueryString(rawSearch: string, excludeKey?: string): string {
  const query = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  if (!query) {
    return "";
  }
  const pairs: Array<[string, string]> = [];
  for (const part of query.split("&")) {
    if (part === "") {
      continue;
    }
    const eqIdx = part.indexOf("=");
    const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? "" : part.slice(eqIdx + 1);
    const decodedKey = safeDecodeURIComponent(rawKey);
    if (excludeKey && decodedKey === excludeKey) {
      continue;
    }
    const encKey = encodeRfc3986(decodedKey);
    const encVal = encodeRfc3986(safeDecodeURIComponent(rawVal));
    pairs.push([encKey, encVal]);
  }
  pairs.sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

export function parseAmzDate(amzDate: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate.trim());
  if (!m) {
    return null;
  }
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);
  const ms = Date.UTC(year, month, day, hour, min, sec);
  const d = new Date(ms);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== min ||
    d.getUTCSeconds() !== sec
  ) {
    return null;
  }
  return ms;
}

export function formatAmzDate(ms: number): { amzDate: string; dateStamp: string } {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateStamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const amzDate = `${dateStamp}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return { amzDate, dateStamp };
}

function normalizeHeaderValue(val: string): string {
  return val.trim().replace(/\s+/g, " ");
}

function buildCanonicalHeaders(
  request: Request,
  url: URL,
  signedHeaderNames: string[],
): { ok: true; canonicalHeaders: string; signedHeadersStr: string } | { ok: false; missing: string } {
  const uniqueSorted = [...new Set(signedHeaderNames.map((h) => h.trim().toLowerCase()))].sort();
  if (uniqueSorted.length === 0 || !uniqueSorted.includes("host")) {
    return { ok: false, missing: "host" };
  }

  let canonicalHeaders = "";
  for (const name of uniqueSorted) {
    let val = request.headers.get(name);
    if (val === null && name === "host") {
      val = url.host;
    }
    if (val === null) {
      return { ok: false, missing: name };
    }
    canonicalHeaders += `${name}:${normalizeHeaderValue(val)}\n`;
  }

  return {
    ok: true,
    canonicalHeaders,
    signedHeadersStr: uniqueSorted.join(";"),
  };
}

async function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Promise<Uint8Array> {
  const kDate = await hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

async function computeSigV4Signature(params: {
  secretAccessKey: string;
  dateStamp: string;
  region: string;
  service: string;
  terminator?: string;
  amzDate: string;
  canonicalRequest: string;
}): Promise<string> {
  const terminator = params.terminator ?? "aws4_request";
  const scopeString = `${params.dateStamp}/${params.region}/${params.service}/${terminator}`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    params.amzDate,
    scopeString,
    await sha256Hex(params.canonicalRequest),
  ].join("\n");
  const signingKey = await deriveSigningKey(
    params.secretAccessKey,
    params.dateStamp,
    params.region,
    params.service,
  );
  return hmacSha256Hex(signingKey, stringToSign);
}

function parseCredentialScope(credential: string): {
  accessKeyId: string;
  dateStamp: string;
  region: string;
  service: string;
  terminator: string;
} | null {
  const parts = credential.split("/");
  if (parts.length !== 5) {
    return null;
  }
  const [accessKeyId, dateStamp, region, service, terminator] = parts;
  if (!accessKeyId || !dateStamp || !/^\d{8}$/.test(dateStamp) || !region || !service || !terminator) {
    return null;
  }
  return { accessKeyId, dateStamp, region, service, terminator };
}

function parseAuthorizationHeader(authHeader: string): {
  credential: string;
  signedHeaders: string[];
  signature: string;
} | null {
  const trimmed = authHeader.trim();
  if (!trimmed.startsWith("AWS4-HMAC-SHA256 ")) {
    return null;
  }
  const rest = trimmed.slice("AWS4-HMAC-SHA256 ".length);
  const fields: Record<string, string> = {};
  for (const part of rest.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    fields[k] = v;
  }
  if (!fields.Credential || !fields.SignedHeaders || !fields.Signature) {
    return null;
  }
  return {
    credential: fields.Credential,
    signedHeaders: fields.SignedHeaders.split(";").filter(Boolean),
    signature: fields.Signature.toLowerCase(),
  };
}

export async function verifySigV4(
  request: Request,
  accessKeys: Record<string, string>,
  nowMs = Date.now(),
): Promise<SigV4Result> {
  const url = new URL(request.url);
  const authHeader = request.headers.get("Authorization");
  const queryAlgo = url.searchParams.get("X-Amz-Algorithm");

  if (queryAlgo !== null) {
    return verifyPresignedSigV4(request, url, accessKeys, nowMs);
  }
  if (authHeader !== null) {
    return verifyHeaderSigV4(request, url, authHeader, accessKeys, nowMs);
  }

  return {
    ok: false,
    status: 403,
    code: "AccessDenied",
    message: "Missing authentication credentials",
  };
}

async function verifyHeaderSigV4(
  request: Request,
  url: URL,
  authHeader: string,
  accessKeys: Record<string, string>,
  nowMs: number,
): Promise<SigV4Result> {
  const parsedAuth = parseAuthorizationHeader(authHeader);
  if (!parsedAuth) {
    return {
      ok: false,
      status: 400,
      code: "AuthorizationHeaderMalformed",
      message: "The authorization header is malformed.",
    };
  }

  const scope = parseCredentialScope(parsedAuth.credential);
  if (!scope || scope.service !== "s3" || scope.terminator !== "aws4_request") {
    return {
      ok: false,
      status: 400,
      code: "AuthorizationHeaderMalformed",
      message: "Invalid credential scope.",
    };
  }

  const secretKey = accessKeys[scope.accessKeyId];
  if (!secretKey) {
    return {
      ok: false,
      status: 403,
      code: "InvalidAccessKeyId",
      message: "The AWS Access Key Id you provided does not exist in our records.",
    };
  }

  const amzDateStr =
    request.headers.get("x-amz-date") ?? request.headers.get("date");
  if (!amzDateStr) {
    return {
      ok: false,
      status: 403,
      code: "AccessDenied",
      message: "Missing x-amz-date header.",
    };
  }

  let amzDateMs = parseAmzDate(amzDateStr);
  let canonicalAmzDate = amzDateStr;
  if (amzDateMs === null) {
    const parsedHttpDate = Date.parse(amzDateStr);
    if (!Number.isFinite(parsedHttpDate)) {
      return {
        ok: false,
        status: 403,
        code: "AccessDenied",
        message: "Invalid date header.",
      };
    }
    amzDateMs = parsedHttpDate;
    canonicalAmzDate = formatAmzDate(amzDateMs).amzDate;
  }

  const { dateStamp } = formatAmzDate(amzDateMs);
  if (dateStamp !== scope.dateStamp) {
    return {
      ok: false,
      status: 400,
      code: "AuthorizationHeaderMalformed",
      message: "Credential date does not match request timestamp.",
    };
  }

  if (Math.abs(nowMs - amzDateMs) > MAX_CLOCK_SKEW_MS) {
    return {
      ok: false,
      status: 403,
      code: "RequestTimeTooSkewed",
      message: "The difference between the request time and the current time is too large.",
    };
  }

  const headerCheck = buildCanonicalHeaders(request, url, parsedAuth.signedHeaders);
  if (!headerCheck.ok) {
    return {
      ok: false,
      status: 400,
      code: "AuthorizationHeaderMalformed",
      message: `Missing signed header: ${headerCheck.missing}`,
    };
  }

  const payloadHash =
    request.headers.get("x-amz-content-sha256") ?? "UNSIGNED-PAYLOAD";

  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalizePath(url.pathname),
    canonicalizeQueryString(url.search),
    headerCheck.canonicalHeaders,
    headerCheck.signedHeadersStr,
    payloadHash,
  ].join("\n");

  const expectedSig = await computeSigV4Signature({
    secretAccessKey: secretKey,
    dateStamp: scope.dateStamp,
    region: scope.region,
    service: scope.service,
    terminator: scope.terminator,
    amzDate: canonicalAmzDate,
    canonicalRequest,
  });

  if (!timingSafeEqualStrings(expectedSig, parsedAuth.signature)) {
    return {
      ok: false,
      status: 403,
      code: "SignatureDoesNotMatch",
      message: "The request signature we calculated does not match the signature you provided.",
    };
  }

  return {
    ok: true,
    accessKeyId: scope.accessKeyId,
    payloadHash,
    isPresigned: false,
    region: scope.region,
  };
}

async function verifyPresignedSigV4(
  request: Request,
  url: URL,
  accessKeys: Record<string, string>,
  nowMs: number,
): Promise<SigV4Result> {
  const algo = url.searchParams.get("X-Amz-Algorithm");
  const cred = url.searchParams.get("X-Amz-Credential");
  const amzDateStr = url.searchParams.get("X-Amz-Date");
  const expiresStr = url.searchParams.get("X-Amz-Expires");
  const signedHeadersRaw = url.searchParams.get("X-Amz-SignedHeaders");
  const signature = url.searchParams.get("X-Amz-Signature")?.toLowerCase();

  if (
    algo !== "AWS4-HMAC-SHA256" ||
    !cred ||
    !amzDateStr ||
    !expiresStr ||
    !signedHeadersRaw ||
    !signature
  ) {
    return {
      ok: false,
      status: 403,
      code: "AccessDenied",
      message: "Malformed presigned URL query parameters.",
    };
  }

  const scope = parseCredentialScope(cred);
  if (!scope || scope.service !== "s3" || scope.terminator !== "aws4_request") {
    return {
      ok: false,
      status: 403,
      code: "AccessDenied",
      message: "Invalid presigned credential scope.",
    };
  }

  const secretKey = accessKeys[scope.accessKeyId];
  if (!secretKey) {
    return {
      ok: false,
      status: 403,
      code: "InvalidAccessKeyId",
      message: "The AWS Access Key Id you provided does not exist in our records.",
    };
  }

  const amzDateMs = parseAmzDate(amzDateStr);
  if (amzDateMs === null) {
    return {
      ok: false,
      status: 403,
      code: "AccessDenied",
      message: "Invalid X-Amz-Date parameter.",
    };
  }
  if (formatAmzDate(amzDateMs).dateStamp !== scope.dateStamp) {
    return {
      ok: false,
      status: 403,
      code: "AccessDenied",
      message: "X-Amz-Date does not match credential date.",
    };
  }

  const expiresSec = Number(expiresStr);
  if (!Number.isInteger(expiresSec) || expiresSec < 1 || expiresSec > MAX_PRESIGN_EXPIRES_SEC) {
    return {
      ok: false,
      status: 403,
      code: "AccessDenied",
      message: "Invalid X-Amz-Expires value.",
    };
  }

  if (amzDateMs - nowMs > MAX_CLOCK_SKEW_MS) {
    return {
      ok: false,
      status: 403,
      code: "RequestTimeTooSkewed",
      message: "Presigned request timestamp is too far in the future.",
    };
  }

  if (nowMs > amzDateMs + expiresSec * 1000) {
    return {
      ok: false,
      status: 403,
      code: "AccessDenied",
      message: "Request has expired.",
    };
  }

  const headerCheck = buildCanonicalHeaders(
    request,
    url,
    signedHeadersRaw.split(";").filter(Boolean),
  );
  if (!headerCheck.ok) {
    return {
      ok: false,
      status: 403,
      code: "AccessDenied",
      message: `Missing signed header: ${headerCheck.missing}`,
    };
  }

  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalizePath(url.pathname),
    canonicalizeQueryString(url.search, "X-Amz-Signature"),
    headerCheck.canonicalHeaders,
    headerCheck.signedHeadersStr,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const expectedSig = await computeSigV4Signature({
    secretAccessKey: secretKey,
    dateStamp: scope.dateStamp,
    region: scope.region,
    service: scope.service,
    terminator: scope.terminator,
    amzDate: amzDateStr,
    canonicalRequest,
  });

  if (!timingSafeEqualStrings(expectedSig, signature)) {
    return {
      ok: false,
      status: 403,
      code: "SignatureDoesNotMatch",
      message: "The request signature we calculated does not match the signature you provided.",
    };
  }

  return {
    ok: true,
    accessKeyId: scope.accessKeyId,
    payloadHash: "UNSIGNED-PAYLOAD",
    isPresigned: true,
    region: scope.region,
  };
}

export interface SignPresignedUrlInput {
  method: "GET" | "PUT";
  url: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  expiresSeconds: number;
  nowMs?: number;
  extraQueryParams?: Record<string, string>;
}

export async function signPresignedUrl(input: SignPresignedUrlInput): Promise<string> {
  const nowMs = input.nowMs ?? Date.now();
  const { amzDate, dateStamp } = formatAmzDate(nowMs);
  const url = new URL(input.url);

  const scope = `${dateStamp}/${input.region}/s3/aws4_request`;
  url.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
  url.searchParams.set("X-Amz-Credential", `${input.accessKeyId}/${scope}`);
  url.searchParams.set("X-Amz-Date", amzDate);
  url.searchParams.set("X-Amz-Expires", String(input.expiresSeconds));
  url.searchParams.set("X-Amz-SignedHeaders", "host");
  if (input.extraQueryParams) {
    for (const [k, v] of Object.entries(input.extraQueryParams)) {
      url.searchParams.set(k, v);
    }
  }

  const canonicalRequest = [
    input.method,
    canonicalizePath(url.pathname),
    canonicalizeQueryString(url.search, "X-Amz-Signature"),
    `host:${url.host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const signature = await computeSigV4Signature({
    secretAccessKey: input.secretAccessKey,
    dateStamp,
    region: input.region,
    service: "s3",
    amzDate,
    canonicalRequest,
  });
  url.searchParams.set("X-Amz-Signature", signature);

  return url.toString();
}
