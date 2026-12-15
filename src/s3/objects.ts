import {
  Catalog,
  type ObjectHeadersInput,
  type ObjectPartWithDrive,
  type ObjectRow,
} from "../db/catalog.js";
import { DriveClient, DriveError, type DriveBlobResult } from "../drive/client.js";
import { EMPTY_MD5_HEX, EMPTY_SHA256_HEX, base64ToHex } from "../util/crypto.js";
import { createAwsChunkedDecoder, isAwsChunked, stripAwsChunkedEncoding } from "./aws-chunked.js";
import { parseRangeHeader } from "./range.js";
import {
  copyObjectResultXml,
  deleteObjectsResultXml,
  listObjectsV1Xml,
  listObjectsV2Xml,
  parseDeleteObjectsXml,
  quotedEtag,
  s3ErrorResponse,
  xmlResponse,
} from "./xml.js";

export function extractObjectHeaders(request: Request): ObjectHeadersInput {
  const userMetadata: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower.startsWith("x-amz-meta-")) {
      const metaKey = lower.slice("x-amz-meta-".length);
      if (metaKey) {
        userMetadata[metaKey] = value;
      }
    }
  });

  const contentType =
    request.headers.get("content-type")?.trim() || "application/octet-stream";
  const contentEncoding = stripAwsChunkedEncoding(
    request.headers.get("content-encoding"),
  );
  const contentDisposition = request.headers.get("content-disposition");
  const cacheControl = request.headers.get("cache-control");

  return {
    contentType,
    contentEncoding,
    contentDisposition,
    cacheControl,
    userMetadata,
  };
}

export function parseUserMetadata(raw: string): Record<string, string> {
  try {
    return JSON.parse(raw) as Record<string, string>;
  } catch {
    return {};
  }
}

export function buildObjectResponseHeaders(obj: ObjectRow, url?: URL): Headers {
  const headers = new Headers();
  headers.set("ETag", quotedEtag(obj.etag));
  headers.set("Last-Modified", new Date(obj.created_at).toUTCString());
  headers.set("Accept-Ranges", "bytes");

  const contentType =
    url?.searchParams.get("response-content-type") || obj.content_type;
  headers.set("Content-Type", contentType);

  const contentEncoding =
    url?.searchParams.get("response-content-encoding") ?? obj.content_encoding;
  if (contentEncoding) {
    headers.set("Content-Encoding", contentEncoding);
  }

  const contentDisposition =
    url?.searchParams.get("response-content-disposition") ?? obj.content_disposition;
  if (contentDisposition) {
    headers.set("Content-Disposition", contentDisposition);
  }

  const cacheControl =
    url?.searchParams.get("response-cache-control") ?? obj.cache_control;
  if (cacheControl) {
    headers.set("Cache-Control", cacheControl);
  }

  for (const [k, v] of Object.entries(parseUserMetadata(obj.user_metadata))) {
    headers.set(`x-amz-meta-${k}`, v);
  }

  return headers;
}

export function streamObjectParts(
  parts: ObjectPartWithDrive[],
  drive: DriveClient,
  rangeStart: number,
  rangeEnd: number,
): ReadableStream<Uint8Array> {
  const abortController = new AbortController();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let currentReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      try {
        for (const part of parts) {
          if (abortController.signal.aborted) {
            return;
          }
          const partEnd = part.byte_offset + part.byte_length - 1;
          const overlapStart = Math.max(rangeStart, part.byte_offset);
          const overlapEnd = Math.min(rangeEnd, partEnd);
          if (overlapStart > overlapEnd) {
            continue;
          }

          const localStart = overlapStart - part.byte_offset;
          const localEnd = overlapEnd - part.byte_offset;

          const driveResp = await drive.downloadRange(
            part.drive_file_id,
            { start: localStart, end: localEnd },
            abortController.signal,
          );
          if (!driveResp.body) {
            throw new DriveError(502, "Drive download response missing body", true);
          }

          currentReader = driveResp.body.getReader();
          while (true) {
            const { done, value } = await currentReader.read();
            if (done) {
              break;
            }
            if (value && value.byteLength > 0) {
              controller.enqueue(value);
            }
          }
          currentReader = null;
        }
        controller.close();
      } catch (err) {
        if (!abortController.signal.aborted) {
          controller.error(err);
        }
      } finally {
        if (currentReader) {
          await currentReader.cancel().catch(() => {});
        }
      }
    },
    cancel() {
      abortController.abort();
    },
  });
}

function normalizeEtagList(header: string): string[] {
  return header
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function etagMatches(etag: string, candidate: string): boolean {
  if (candidate === "*") return true;
  const cleanTarget = etag.replace(/^"+|"+$/g, "");
  const cleanCand = candidate.replace(/^W\//i, "").replace(/^"+|"+$/g, "");
  return cleanTarget === cleanCand;
}

export async function cleanupOrphanDriveBlob(
  drive: DriveClient,
  catalog: Catalog,
  blobId: string,
  uploaded: DriveBlobResult,
  now: number,
): Promise<void> {
  try {
    await drive.deleteFile(uploaded.id);
  } catch {
    await catalog.recordOrphanBlobForGc({
      id: blobId,
      driveFileId: uploaded.id,
      size: uploaded.size,
      md5: uploaded.md5Checksum,
      sha256: uploaded.sha256Checksum,
      now,
    });
  }
}

interface StreamUploadValidation {
  expectedLength: number | null;
  expectedSha256Hex: string | null;
  expectedMd5Hex: string | null;
}

function extractExpectedDigests(
  request: Request,
  payloadHash: string,
): { ok: true; value: StreamUploadValidation } | { ok: false; code: string; message: string } {
  const chunked = isAwsChunked(request);
  const rawLen = chunked
    ? request.headers.get("x-amz-decoded-content-length")
    : request.headers.get("content-length");

  let expectedLength: number | null = null;
  if (rawLen !== null) {
    const parsed = Number(rawLen);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return { ok: false, code: "InvalidArgument", message: "Invalid content length." };
    }
    expectedLength = parsed;
  }

  let expectedSha256Hex: string | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(payloadHash)) {
    expectedSha256Hex = payloadHash.toLowerCase();
  }

  const shaHeader = request.headers.get("x-amz-checksum-sha256");
  if (shaHeader !== null) {
    const hex = base64ToHex(shaHeader);
    if (!hex || hex.length !== 64) {
      return {
        ok: false,
        code: "InvalidDigest",
        message: "The x-amz-checksum-sha256 you specified is invalid.",
      };
    }
    if (expectedSha256Hex && expectedSha256Hex !== hex) {
      return {
        ok: false,
        code: "XAmzContentSHA256Mismatch",
        message: "Checksum headers do not match.",
      };
    }
    expectedSha256Hex = hex;
  }

  let expectedMd5Hex: string | null = null;
  const md5Header = request.headers.get("content-md5");
  if (md5Header !== null) {
    const hex = base64ToHex(md5Header);
    if (!hex || hex.length !== 32) {
      return {
        ok: false,
        code: "InvalidDigest",
        message: "The Content-MD5 you specified was invalid.",
      };
    }
    expectedMd5Hex = hex;
  }

  return {
    ok: true,
    value: { expectedLength, expectedSha256Hex, expectedMd5Hex },
  };
}

export async function uploadAndVerifyStream(params: {
  request: Request;
  drive: DriveClient;
  catalog: Catalog;
  payloadHash: string;
  blobId: string;
  resource: string;
  requestId: string;
  now: number;
}): Promise<
  | { ok: true; blob: DriveBlobResult | null }
  | { ok: false; response: Response }
> {
  const { request, drive, catalog, payloadHash, blobId, resource, requestId, now } = params;

  const badRequest = (code: string, message: string): { ok: false; response: Response } => ({
    ok: false,
    response: s3ErrorResponse({ code, message, status: 400, resource, requestId }),
  });

  const rejectUploaded = async (
    uploaded: DriveBlobResult,
    code: string,
    message: string,
  ): Promise<{ ok: false; response: Response }> => {
    await cleanupOrphanDriveBlob(drive, catalog, blobId, uploaded, now);
    return badRequest(code, message);
  };

  const expectedCheck = extractExpectedDigests(request, payloadHash);
  if (!expectedCheck.ok) {
    return badRequest(expectedCheck.code, expectedCheck.message);
  }
  const { expectedLength, expectedSha256Hex, expectedMd5Hex } = expectedCheck.value;
  const chunked = isAwsChunked(request);

  if (!chunked && (expectedLength === 0 || request.body === null)) {
    if (expectedLength !== null && expectedLength > 0) {
      return badRequest(
        "IncompleteBody",
        "You did not provide the number of bytes specified by the Content-Length HTTP header.",
      );
    }
    if (expectedSha256Hex && expectedSha256Hex !== EMPTY_SHA256_HEX) {
      return badRequest(
        "XAmzContentSHA256Mismatch",
        "The provided 'x-amz-content-sha256' header does not match what was computed.",
      );
    }
    if (expectedMd5Hex && expectedMd5Hex !== EMPTY_MD5_HEX) {
      return badRequest(
        "BadDigest",
        "The Content-MD5 you specified did not match what we received.",
      );
    }
    return { ok: true, blob: null };
  }

  let uploadBody: ReadableStream<Uint8Array> | Uint8Array = request.body ?? new Uint8Array(0);
  let trailersPromise: Promise<Record<string, string>> | null = null;

  if (chunked && request.body) {
    const decoded = createAwsChunkedDecoder(request.body);
    uploadBody = decoded.readable;
    trailersPromise = decoded.trailers;

    if (expectedLength === 0) {
      // Drain small chunked framing + trailers without sending 0 bytes to Drive.
      const reader = decoded.readable.getReader();
      let drainedBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          drainedBytes += value?.byteLength ?? 0;
        }
      } catch {
        return badRequest("IncompleteBody", "Malformed aws-chunked payload.");
      }
      if (drainedBytes !== 0) {
        return badRequest(
          "IncompleteBody",
          "Decoded byte count did not match x-amz-decoded-content-length.",
        );
      }
      const trailers = await trailersPromise;
      const trailerSha = trailers["x-amz-checksum-sha256"];
      if (trailerSha) {
        const hex = base64ToHex(trailerSha);
        if (!hex || hex !== EMPTY_SHA256_HEX) {
          return badRequest("BadDigest", "The SHA-256 trailer checksum did not match.");
        }
      }
      return { ok: true, blob: null };
    }
  }

  let uploaded: DriveBlobResult;
  try {
    uploaded = await drive.uploadBlob({
      blobId,
      body: uploadBody,
      contentLength: expectedLength,
    });
  } catch (err) {
    if (err instanceof DriveError && (err.status === 429 || err.status >= 500)) {
      return {
        ok: false,
        response: s3ErrorResponse({
          code: "SlowDown",
          message: err.message,
          status: 503,
          resource,
          requestId,
        }),
      };
    }
    return {
      ok: false,
      response: s3ErrorResponse({
        code: "InternalError",
        message: err instanceof Error ? err.message : "Upload failed",
        status: 500,
        resource,
        requestId,
      }),
    };
  }

  let trailerShaHex: string | null = null;
  if (trailersPromise) {
    try {
      const trailers = await trailersPromise;
      const tSha = trailers["x-amz-checksum-sha256"];
      if (tSha) {
        const hex = base64ToHex(tSha);
        if (!hex || hex.length !== 64) {
          return rejectUploaded(uploaded, "InvalidDigest", "Invalid trailing x-amz-checksum-sha256.");
        }
        trailerShaHex = hex;
      }
    } catch {
      return rejectUploaded(uploaded, "IncompleteBody", "Malformed aws-chunked trailer.");
    }
  }

  if (expectedLength !== null && uploaded.size !== expectedLength) {
    return rejectUploaded(
      uploaded,
      "IncompleteBody",
      "Uploaded byte count did not match expected content length.",
    );
  }

  if (expectedSha256Hex && uploaded.sha256Checksum !== expectedSha256Hex) {
    return rejectUploaded(
      uploaded,
      "XAmzContentSHA256Mismatch",
      "The provided 'x-amz-content-sha256' header does not match what was computed.",
    );
  }

  if (trailerShaHex && uploaded.sha256Checksum !== trailerShaHex) {
    return rejectUploaded(
      uploaded,
      "BadDigest",
      "The SHA-256 checksum trailer did not match what we received.",
    );
  }

  if (expectedMd5Hex && uploaded.md5Checksum !== expectedMd5Hex) {
    return rejectUploaded(
      uploaded,
      "BadDigest",
      "The Content-MD5 you specified did not match what we received.",
    );
  }

  return { ok: true, blob: uploaded };
}

export async function handlePutObject(params: {
  request: Request;
  catalog: Catalog;
  drive: DriveClient;
  bucket: string;
  key: string;
  payloadHash: string;
  requestId: string;
  now?: number;
}): Promise<Response> {
  const now = params.now ?? Date.now();
  const resource = `/${params.bucket}/${params.key}`;
  const bucketRow = await params.catalog.getBucket(params.bucket);
  if (!bucketRow) {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified bucket does not exist.",
      status: 404,
      resource,
      requestId: params.requestId,
    });
  }

  const blobId = crypto.randomUUID();
  const result = await uploadAndVerifyStream({
    request: params.request,
    drive: params.drive,
    catalog: params.catalog,
    payloadHash: params.payloadHash,
    blobId,
    resource,
    requestId: params.requestId,
    now,
  });
  if (!result.ok) {
    return result.response;
  }

  const headers = extractObjectHeaders(params.request);
  const versionId = crypto.randomUUID();

  try {
    await params.catalog.commitSinglePartObject({
      bucket: params.bucket,
      key: params.key,
      versionId,
      now,
      headers,
      blob: result.blob
        ? {
            id: blobId,
            driveFileId: result.blob.id,
            size: result.blob.size,
            md5: result.blob.md5Checksum,
            sha256: result.blob.sha256Checksum,
          }
        : null,
    });
  } catch (err) {
    if (result.blob) {
      await cleanupOrphanDriveBlob(
        params.drive,
        params.catalog,
        blobId,
        result.blob,
        now,
      );
    }
    throw err;
  }

  const etag = result.blob ? result.blob.md5Checksum : EMPTY_MD5_HEX;
  return new Response(null, {
    status: 200,
    headers: {
      ETag: quotedEtag(etag),
      "x-amz-request-id": params.requestId,
    },
  });
}

export async function handleHeadOrGetObject(params: {
  request: Request;
  catalog: Catalog;
  drive: DriveClient;
  bucket: string;
  key: string;
  isHead: boolean;
  maxChunksPerGet: number;
  requestId: string;
}): Promise<Response> {
  const { request, catalog, drive, bucket, key, isHead, maxChunksPerGet, requestId } = params;
  const resource = `/${bucket}/${key}`;

  const bucketRow = await catalog.getBucket(bucket);
  if (!bucketRow) {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified bucket does not exist.",
      status: 404,
      resource,
      requestId,
      isHead,
    });
  }

  const obj = await catalog.getObject(bucket, key);
  if (!obj) {
    return s3ErrorResponse({
      code: "NoSuchKey",
      message: "The specified key does not exist.",
      status: 404,
      resource,
      requestId,
      isHead,
    });
  }

  const url = new URL(request.url);
  const headers = buildObjectResponseHeaders(obj, url);
  headers.set("x-amz-request-id", requestId);

  const ifMatch = request.headers.get("if-match");
  if (ifMatch !== null) {
    const candidates = normalizeEtagList(ifMatch);
    if (!candidates.some((c) => etagMatches(obj.etag, c))) {
      return s3ErrorResponse({
        code: "PreconditionFailed",
        message: "At least one pre-condition you specified did not hold.",
        status: 412,
        resource,
        requestId,
        isHead,
      });
    }
  }

  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch !== null) {
    const candidates = normalizeEtagList(ifNoneMatch);
    if (candidates.some((c) => etagMatches(obj.etag, c))) {
      return new Response(null, { status: 304, headers });
    }
  }

  const parsedRange = parseRangeHeader(request.headers.get("range"), obj.size);
  if (parsedRange.kind === "unsatisfiable") {
    return s3ErrorResponse({
      code: "InvalidRange",
      message: "The requested range is not satisfiable.",
      status: 416,
      resource,
      requestId,
      isHead,
      extraHeaders: { "Content-Range": `bytes */${obj.size}` },
    });
  }

  if (obj.size === 0) {
    headers.set("Content-Length", "0");
    return new Response(isHead ? null : new Uint8Array(0), { status: 200, headers });
  }

  const rangeStart = parsedRange.kind === "single" ? parsedRange.start : 0;
  const rangeEnd = parsedRange.kind === "single" ? parsedRange.end : obj.size - 1;
  const contentLength = rangeEnd - rangeStart + 1;

  headers.set("Content-Length", String(contentLength));
  if (parsedRange.kind === "single") {
    headers.set("Content-Range", `bytes ${rangeStart}-${rangeEnd}/${obj.size}`);
  }

  if (isHead) {
    return new Response(null, {
      status: parsedRange.kind === "single" ? 206 : 200,
      headers,
    });
  }

  const parts = await catalog.getOverlappingParts(obj.version_id, rangeStart, rangeEnd);
  if (parts.length > maxChunksPerGet) {
    return s3ErrorResponse({
      code: "SlowDown",
      message: `Object requires ${parts.length} chunks, exceeding MAX_CHUNKS_PER_GET=${maxChunksPerGet}. Issue a Range GET or upload with 64 MB parts.`,
      status: 503,
      resource,
      requestId,
    });
  }

  const bodyStream = streamObjectParts(parts, drive, rangeStart, rangeEnd);
  return new Response(bodyStream, {
    status: parsedRange.kind === "single" ? 206 : 200,
    headers,
  });
}

export async function handleDeleteObject(params: {
  catalog: Catalog;
  bucket: string;
  key: string;
  requestId: string;
  now?: number;
}): Promise<Response> {
  const bucketRow = await params.catalog.getBucket(params.bucket);
  if (!bucketRow) {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified bucket does not exist.",
      status: 404,
      resource: `/${params.bucket}/${params.key}`,
      requestId: params.requestId,
    });
  }
  await params.catalog.deleteObject(params.bucket, params.key, params.now ?? Date.now());
  return new Response(null, {
    status: 204,
    headers: { "x-amz-request-id": params.requestId },
  });
}

export async function handleDeleteObjects(params: {
  request: Request;
  catalog: Catalog;
  bucket: string;
  requestId: string;
  now?: number;
}): Promise<Response> {
  const resource = `/${params.bucket}?delete`;
  const bucketRow = await params.catalog.getBucket(params.bucket);
  if (!bucketRow) {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified bucket does not exist.",
      status: 404,
      resource,
      requestId: params.requestId,
    });
  }

  const xmlText = await params.request.text();
  const parsed = parseDeleteObjectsXml(xmlText);
  if (!parsed || parsed.keys.length > 1000) {
    return s3ErrorResponse({
      code: "MalformedXML",
      message: "The XML you provided was not well-formed or did not validate against our published schema.",
      status: 400,
      resource,
      requestId: params.requestId,
    });
  }

  await params.catalog.deleteObjectsBatch(
    params.bucket,
    parsed.keys,
    params.now ?? Date.now(),
  );

  return xmlResponse(deleteObjectsResultXml(parsed.keys, parsed.quiet), 200, {
    "x-amz-request-id": params.requestId,
  });
}

function parseCopySource(rawHeader: string): { bucket: string; key: string } | null {
  let pathPart = rawHeader.trim();
  const qIdx = pathPart.indexOf("?");
  if (qIdx !== -1) {
    pathPart = pathPart.slice(0, qIdx);
  }
  if (pathPart.startsWith("/")) {
    pathPart = pathPart.slice(1);
  }
  const slashIdx = pathPart.indexOf("/");
  if (slashIdx <= 0) {
    return null;
  }
  const rawBucket = pathPart.slice(0, slashIdx);
  const rawKey = pathPart.slice(slashIdx + 1);
  if (!rawKey) {
    return null;
  }
  try {
    return {
      bucket: decodeURIComponent(rawBucket),
      key: decodeURIComponent(rawKey),
    };
  } catch {
    return null;
  }
}

export async function handleCopyObject(params: {
  request: Request;
  catalog: Catalog;
  destBucket: string;
  destKey: string;
  requestId: string;
  now?: number;
}): Promise<Response> {
  const now = params.now ?? Date.now();
  const resource = `/${params.destBucket}/${params.destKey}`;

  const destBucketRow = await params.catalog.getBucket(params.destBucket);
  if (!destBucketRow) {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified bucket does not exist.",
      status: 404,
      resource,
      requestId: params.requestId,
    });
  }

  const copySourceRaw = params.request.headers.get("x-amz-copy-source");
  const parsedSource = copySourceRaw ? parseCopySource(copySourceRaw) : null;
  if (!parsedSource) {
    return s3ErrorResponse({
      code: "InvalidArgument",
      message: "Invalid x-amz-copy-source header.",
      status: 400,
      resource,
      requestId: params.requestId,
    });
  }

  const srcBucketRow = await params.catalog.getBucket(parsedSource.bucket);
  if (!srcBucketRow) {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified source bucket does not exist.",
      status: 404,
      resource: `/${parsedSource.bucket}/${parsedSource.key}`,
      requestId: params.requestId,
    });
  }

  const srcObj = await params.catalog.getObject(parsedSource.bucket, parsedSource.key);
  if (!srcObj) {
    return s3ErrorResponse({
      code: "NoSuchKey",
      message: "The specified key does not exist.",
      status: 404,
      resource: `/${parsedSource.bucket}/${parsedSource.key}`,
      requestId: params.requestId,
    });
  }

  const directive = (
    params.request.headers.get("x-amz-metadata-directive") || "COPY"
  ).toUpperCase();

  const headers: ObjectHeadersInput =
    directive === "REPLACE"
      ? extractObjectHeaders(params.request)
      : {
          contentType: srcObj.content_type,
          contentEncoding: srcObj.content_encoding,
          contentDisposition: srcObj.content_disposition,
          cacheControl: srcObj.cache_control,
          userMetadata: parseUserMetadata(srcObj.user_metadata),
        };

  const sourceParts =
    srcObj.size === 0
      ? []
      : await params.catalog.getObjectPartsWithDrive(srcObj.version_id);

  await params.catalog.copyObject({
    source: srcObj,
    sourceParts,
    destBucket: params.destBucket,
    destKey: params.destKey,
    newVersionId: crypto.randomUUID(),
    now,
    headers,
  });

  return xmlResponse(copyObjectResultXml(srcObj.etag, now), 200, {
    "x-amz-request-id": params.requestId,
  });
}

export async function handleListObjects(params: {
  url: URL;
  catalog: Catalog;
  bucket: string;
  requestId: string;
}): Promise<Response> {
  const { url, catalog, bucket, requestId } = params;
  const resource = `/${bucket}`;

  const bucketRow = await catalog.getBucket(bucket);
  if (!bucketRow) {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified bucket does not exist.",
      status: 404,
      resource,
      requestId,
    });
  }

  const isV2 = url.searchParams.get("list-type") === "2";
  const prefix = url.searchParams.get("prefix") ?? "";
  const delimiter = url.searchParams.get("delimiter") ?? "";
  const maxKeysRaw = url.searchParams.get("max-keys");
  const maxKeys =
    maxKeysRaw !== null ? Math.max(0, Math.min(1000, Number.parseInt(maxKeysRaw, 10) || 0)) : 1000;

  if (isV2) {
    const startAfter = url.searchParams.get("start-after") ?? undefined;
    const continuationToken = url.searchParams.get("continuation-token") ?? undefined;
    const page = await catalog.listObjectsPage({
      bucket,
      prefix,
      delimiter,
      maxKeys,
      startAfter,
      continuationToken,
    });
    return xmlResponse(
      listObjectsV2Xml({
        bucket,
        prefix,
        delimiter,
        maxKeys,
        startAfter,
        continuationToken,
        nextContinuationToken: page.nextContinuationToken,
        isTruncated: page.isTruncated,
        contents: page.contents,
        commonPrefixes: page.commonPrefixes,
      }),
      200,
      { "x-amz-request-id": requestId },
    );
  }

  const marker = url.searchParams.get("marker") ?? undefined;
  const page = await catalog.listObjectsPage({
    bucket,
    prefix,
    delimiter,
    maxKeys,
    marker,
  });
  return xmlResponse(
    listObjectsV1Xml({
      bucket,
      prefix,
      delimiter,
      maxKeys,
      marker,
      nextMarker: page.nextMarker,
      isTruncated: page.isTruncated,
      contents: page.contents,
      commonPrefixes: page.commonPrefixes,
    }),
    200,
    { "x-amz-request-id": requestId },
  );
}
