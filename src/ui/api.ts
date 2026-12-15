import {
  clearSessionCookie,
  createSessionCookie,
  verifySessionCookie,
  verifyUiCredentials,
  type SessionPayload,
} from "../auth/session.js";
import { encodeRfc3986, signPresignedUrl } from "../auth/sigv4.js";
import { Catalog, type ObjectHeadersInput } from "../db/catalog.js";
import { DriveClient } from "../drive/client.js";
import type { AppConfig, Env } from "../env.js";
import { isValidBucketName } from "../s3/buckets.js";
import { completeMultipartUpload } from "../s3/multipart.js";
import {
  buildObjectResponseHeaders,
  parseUserMetadata,
  streamObjectParts,
} from "../s3/objects.js";
import { parseRangeHeader } from "../s3/range.js";

const ALLOWED_PRESIGN_TTL = new Set([3600, 86400, 604800]);

function json(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(data), { status, headers });
}

async function readJsonBody<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

function attachmentDisposition(key: string): string {
  const fileName = key.split("/").pop() || "download";
  const safeName = fileName.replace(/["\\\r\n]/g, "_");
  return `attachment; filename="${safeName}"`;
}

function getSigningCredentials(
  session: SessionPayload,
  config: AppConfig,
): { accessKeyId: string; secretAccessKey: string } {
  if (session.accessKeyId && config.s3AccessKeys[session.accessKeyId]) {
    return {
      accessKeyId: session.accessKeyId,
      secretAccessKey: config.s3AccessKeys[session.accessKeyId]!,
    };
  }
  const firstEntry = Object.entries(config.s3AccessKeys)[0];
  if (!firstEntry) {
    throw new Error("No S3 access keys configured");
  }
  return { accessKeyId: firstEntry[0], secretAccessKey: firstEntry[1] };
}

function encodeS3Path(bucket: string, key: string): string {
  const encodedKey = key.split("/").map(encodeRfc3986).join("/");
  return `/${encodeRfc3986(bucket)}/${encodedKey}`;
}

export async function handleUiApi(params: {
  request: Request;
  url: URL;
  env: Env;
  config: AppConfig;
  drive: DriveClient;
}): Promise<Response> {
  const { request, url, env, config, drive } = params;
  const method = request.method.toUpperCase();
  const path = url.pathname.slice("/_ui/api".length) || "/";
  const isHttps = url.protocol === "https:";

  if (method !== "GET" && method !== "HEAD") {
    if (request.headers.get("x-gds3-csrf") !== "1") {
      return json({ error: "Missing CSRF header" }, 403);
    }
  }

  if (path === "/login" && method === "POST") {
    const body = await readJsonBody<Record<string, unknown>>(request);
    if (!body) {
      return json({ error: "Invalid JSON body" }, 400);
    }
    const auth = await verifyUiCredentials(
      {
        password: typeof body.password === "string" ? body.password : undefined,
        accessKeyId: typeof body.accessKeyId === "string" ? body.accessKeyId : undefined,
        secretAccessKey:
          typeof body.secretAccessKey === "string" ? body.secretAccessKey : undefined,
      },
      config,
    );
    if (!auth.ok) {
      return json({ error: "Invalid credentials" }, 401);
    }
    const cookie = await createSessionCookie(
      { sub: auth.sub, accessKeyId: auth.accessKeyId },
      config.uiSessionSecret,
      isHttps,
    );
    return json(
      { authenticated: true, sub: auth.sub },
      200,
      { "Set-Cookie": cookie },
    );
  }

  if (path === "/logout" && method === "POST") {
    return json(
      { authenticated: false },
      200,
      { "Set-Cookie": clearSessionCookie(isHttps) },
    );
  }

  const session = await verifySessionCookie(
    request.headers.get("Cookie"),
    config.uiSessionSecret,
  );

  if (path === "/session" && method === "GET") {
    return json({
      authenticated: Boolean(session),
      sub: session?.sub ?? null,
      passwordEnabled: Boolean(config.uiPasswordHash),
    });
  }

  if (!session) {
    return json({ error: "Unauthorized" }, 401);
  }

  const catalog = new Catalog(env.DB);

  if (path === "/status" && method === "GET") {
    const [stats, buckets, meta] = await Promise.all([
      catalog.getSystemStats(),
      catalog.listBucketsWithStats(),
      catalog.getAllSystemMeta(),
    ]);

    let lastScrub: unknown = null;
    if (meta.last_scrub_status?.value) {
      try {
        lastScrub = JSON.parse(meta.last_scrub_status.value);
      } catch {
        lastScrub = null;
      }
    }

    return json({
      stats,
      buckets,
      lastBackupAt: meta.last_backup_at ? Number(meta.last_backup_at.value) : null,
      lastBackupFile: meta.last_backup_file?.value ?? null,
      lastGcAt: meta.last_gc_at ? Number(meta.last_gc_at.value) : null,
      lastScrubAt: meta.last_scrub_at ? Number(meta.last_scrub_at.value) : null,
      lastScrub,
    });
  }

  if (path === "/buckets" && method === "POST") {
    const body = await readJsonBody<{ name?: string }>(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const name = body.name?.trim() ?? "";
    if (!isValidBucketName(name)) {
      return json(
        {
          error:
            "Invalid bucket name (3-63 chars, lowercase letters, numbers, dots, hyphens).",
        },
        400,
      );
    }
    await catalog.createBucket(name, Date.now());
    return json({ name }, 201);
  }

  const bucketMatch = /^\/buckets\/([^/]+)(\/.*)?$/.exec(path);
  if (!bucketMatch) {
    return json({ error: "Not found" }, 404);
  }

  let bucket: string;
  try {
    bucket = decodeURIComponent(bucketMatch[1]!);
  } catch {
    return json({ error: "Invalid bucket encoding" }, 400);
  }
  const subPath = bucketMatch[2] || "";

  if (subPath === "" && method === "DELETE") {
    const res = await catalog.deleteBucketIfEmpty(bucket);
    if (res === "not_found") return json({ error: "Bucket not found" }, 404);
    if (res === "not_empty") return json({ error: "Bucket is not empty" }, 409);
    return json({ deleted: true });
  }

  const bucketRow = await catalog.getBucket(bucket);
  if (!bucketRow) {
    return json({ error: "Bucket not found" }, 404);
  }

  if (subPath === "/objects" && method === "GET") {
    const prefix = url.searchParams.get("prefix") ?? "";
    const delimiter = url.searchParams.get("delimiter") ?? "/";
    const token = url.searchParams.get("token") ?? undefined;
    const maxKeys = Math.max(
      1,
      Math.min(200, Number.parseInt(url.searchParams.get("maxKeys") ?? "100", 10) || 100),
    );
    const page = await catalog.listObjectsPage({
      bucket,
      prefix,
      delimiter,
      maxKeys,
      continuationToken: token,
    });
    return json({
      bucket,
      prefix,
      delimiter,
      commonPrefixes: page.commonPrefixes,
      objects: page.contents.map((o) => ({
        key: o.key,
        size: o.size,
        etag: o.etag,
        contentType: o.content_type,
        isMultipart: o.is_multipart === 1,
        partCount: o.part_count,
        createdAt: o.created_at,
      })),
      isTruncated: page.isTruncated,
      nextToken: page.nextContinuationToken ?? null,
    });
  }

  if (subPath === "/object" && method === "GET") {
    const key = url.searchParams.get("key") ?? "";
    if (!key) return json({ error: "Missing key" }, 400);
    const obj = await catalog.getObject(bucket, key);
    if (!obj) return json({ error: "Object not found" }, 404);

    const parts =
      obj.size === 0 ? [] : await catalog.getObjectPartsWithDrive(obj.version_id);

    return json({
      bucket: obj.bucket,
      key: obj.key,
      versionId: obj.version_id,
      size: obj.size,
      etag: obj.etag,
      contentType: obj.content_type,
      contentEncoding: obj.content_encoding,
      contentDisposition: obj.content_disposition,
      cacheControl: obj.cache_control,
      userMetadata: parseUserMetadata(obj.user_metadata),
      isMultipart: obj.is_multipart === 1,
      partCount: obj.part_count,
      createdAt: obj.created_at,
      parts: parts.map((p) => ({
        partNumber: p.part_number,
        byteOffset: p.byte_offset,
        byteLength: p.byte_length,
        md5: p.md5,
        sha256: p.sha256,
      })),
    });
  }

  if (subPath === "/object" && method === "DELETE") {
    const key = url.searchParams.get("key") ?? "";
    if (!key) return json({ error: "Missing key" }, 400);
    await catalog.deleteObject(bucket, key, Date.now());
    return json({ deleted: true });
  }

  if (subPath === "/content" && (method === "GET" || method === "HEAD")) {
    const key = url.searchParams.get("key") ?? "";
    if (!key) return json({ error: "Missing key" }, 400);
    const obj = await catalog.getObject(bucket, key);
    if (!obj) return json({ error: "Object not found" }, 404);

    const headers = buildObjectResponseHeaders(obj);
    headers.set("X-Content-Type-Options", "nosniff");
    if (url.searchParams.get("download") === "1") {
      headers.set("Content-Disposition", attachmentDisposition(key));
    }

    const parsedRange = parseRangeHeader(request.headers.get("range"), obj.size);
    if (parsedRange.kind === "unsatisfiable") {
      return new Response("Requested Range Not Satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${obj.size}` },
      });
    }

    if (obj.size === 0) {
      headers.set("Content-Length", "0");
      return new Response(method === "HEAD" ? null : new Uint8Array(0), {
        status: 200,
        headers,
      });
    }

    const rangeStart = parsedRange.kind === "single" ? parsedRange.start : 0;
    const rangeEnd = parsedRange.kind === "single" ? parsedRange.end : obj.size - 1;
    headers.set("Content-Length", String(rangeEnd - rangeStart + 1));
    if (parsedRange.kind === "single") {
      headers.set("Content-Range", `bytes ${rangeStart}-${rangeEnd}/${obj.size}`);
    }

    if (method === "HEAD") {
      return new Response(null, {
        status: parsedRange.kind === "single" ? 206 : 200,
        headers,
      });
    }

    const parts = await catalog.getOverlappingParts(obj.version_id, rangeStart, rangeEnd);
    if (parts.length > config.maxChunksPerGet) {
      return json(
        {
          error: `Object requires ${parts.length} chunks, exceeding MAX_CHUNKS_PER_GET=${config.maxChunksPerGet}`,
        },
        503,
      );
    }

    const stream = streamObjectParts(parts, drive, rangeStart, rangeEnd);
    return new Response(stream, {
      status: parsedRange.kind === "single" ? 206 : 200,
      headers,
    });
  }

  if (subPath === "/presign" && method === "POST") {
    const body = await readJsonBody<{
      key?: string;
      method?: string;
      expiresSeconds?: number;
      download?: boolean;
    }>(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const key = body.key?.replace(/^\/+/, "") ?? "";
    const targetMethod = body.method === "PUT" ? "PUT" : "GET";
    const expiresSeconds = Number(body.expiresSeconds ?? 3600);
    if (!key) return json({ error: "Missing key" }, 400);
    if (!ALLOWED_PRESIGN_TTL.has(expiresSeconds)) {
      return json({ error: "expiresSeconds must be 3600, 86400, or 604800" }, 400);
    }

    const creds = getSigningCredentials(session, config);
    const targetUrl = `${url.origin}${encodeS3Path(bucket, key)}`;
    const extraQueryParams: Record<string, string> = {};
    if (targetMethod === "GET" && body.download) {
      extraQueryParams["response-content-disposition"] = attachmentDisposition(key);
    }
    const signedUrl = await signPresignedUrl({
      method: targetMethod,
      url: targetUrl,
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      region: config.s3Region,
      expiresSeconds,
      extraQueryParams,
    });
    return json({ url: signedUrl, expiresSeconds });
  }

  if (subPath === "/copy" && method === "POST") {
    const body = await readJsonBody<{
      sourceKey?: string;
      destBucket?: string;
      destKey?: string;
      deleteSource?: boolean;
    }>(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const sourceKey = body.sourceKey ?? "";
    const destBucket = body.destBucket?.trim() || bucket;
    const destKey = body.destKey?.replace(/^\/+/, "") ?? "";
    if (!sourceKey || !destKey) {
      return json({ error: "Missing sourceKey or destKey" }, 400);
    }
    if (!(await catalog.getBucket(destBucket))) {
      return json({ error: "Destination bucket not found" }, 404);
    }
    const source = await catalog.getObject(bucket, sourceKey);
    if (!source) {
      return json({ error: "Source object not found" }, 404);
    }
    if (destBucket === bucket && destKey === sourceKey) {
      return json({ copied: true, destBucket, destKey });
    }

    const sourceParts =
      source.size === 0
        ? []
        : await catalog.getObjectPartsWithDrive(source.version_id);

    const headers: ObjectHeadersInput = {
      contentType: source.content_type,
      contentEncoding: source.content_encoding,
      contentDisposition: source.content_disposition,
      cacheControl: source.cache_control,
      userMetadata: parseUserMetadata(source.user_metadata),
    };

    const now = Date.now();
    await catalog.copyObject({
      source,
      sourceParts,
      destBucket,
      destKey,
      newVersionId: crypto.randomUUID(),
      now,
      headers,
    });

    if (body.deleteSource) {
      await catalog.deleteObject(bucket, sourceKey, now);
    }

    return json({ copied: true, destBucket, destKey });
  }

  if (subPath === "/multipart/create" && method === "POST") {
    const body = await readJsonBody<{ key?: string; contentType?: string }>(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const key = body.key?.replace(/^\/+/, "") ?? "";
    if (!key) return json({ error: "Missing key" }, 400);
    const uploadId = crypto.randomUUID();
    await catalog.createMultipartUpload({
      uploadId,
      bucket,
      key,
      headers: {
        contentType: body.contentType?.trim() || "application/octet-stream",
        contentEncoding: null,
        contentDisposition: null,
        cacheControl: null,
        userMetadata: {},
      },
      now: Date.now(),
    });
    return json({ uploadId, key });
  }

  if (subPath === "/multipart/presign-part" && method === "POST") {
    const body = await readJsonBody<{
      key?: string;
      uploadId?: string;
      partNumber?: number;
    }>(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const key = body.key?.replace(/^\/+/, "") ?? "";
    const uploadId = body.uploadId ?? "";
    const partNumber = Number(body.partNumber);
    if (!key || !uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
      return json({ error: "Invalid key, uploadId, or partNumber" }, 400);
    }
    const upload = await catalog.getMultipartUpload(bucket, key, uploadId);
    if (!upload || upload.state !== "open") {
      return json({ error: "Multipart upload not found" }, 404);
    }

    const creds = getSigningCredentials(session, config);
    const signedUrl = await signPresignedUrl({
      method: "PUT",
      url: `${url.origin}${encodeS3Path(bucket, key)}`,
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      region: config.s3Region,
      expiresSeconds: 3600,
      extraQueryParams: {
        partNumber: String(partNumber),
        uploadId,
      },
    });
    return json({ url: signedUrl });
  }

  if (subPath === "/multipart/complete" && method === "POST") {
    const body = await readJsonBody<{
      key?: string;
      uploadId?: string;
      parts?: Array<{ partNumber: number; etag: string }>;
    }>(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const key = body.key?.replace(/^\/+/, "") ?? "";
    const uploadId = body.uploadId ?? "";
    const reqParts = body.parts ?? [];
    if (!key || !uploadId || reqParts.length === 0) {
      return json({ error: "Missing key, uploadId, or parts" }, 400);
    }

    const sorted = [...reqParts].sort((a, b) => a.partNumber - b.partNumber);
    const result = await completeMultipartUpload({
      catalog,
      bucket,
      key,
      uploadId,
      requestedParts: sorted,
      now: Date.now(),
    });

    if (!result.ok) {
      switch (result.reason) {
        case "missing":
          return json({ error: "Upload not found" }, 404);
        case "busy":
          return json({ error: "Upload already completing" }, 409);
        case "invalid_part":
          return json({ error: `Invalid or missing part ${result.partNumber}` }, 400);
        case "too_small":
          return json({ error: `Part ${result.partNumber} is below 5 MiB minimum` }, 400);
      }
    }

    return json({ key, etag: result.etag, size: result.totalSize });
  }

  if (subPath === "/multipart/abort" && method === "POST") {
    const body = await readJsonBody<{ key?: string; uploadId?: string }>(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const key = body.key?.replace(/^\/+/, "") ?? "";
    const uploadId = body.uploadId ?? "";
    const upload = await catalog.getMultipartUpload(bucket, key, uploadId);
    if (!upload) {
      return json({ aborted: false });
    }
    await catalog.abortMultipartUpload(uploadId, Date.now());
    return json({ aborted: true });
  }

  return json({ error: "Not found" }, 404);
}
