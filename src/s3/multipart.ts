import { Catalog } from "../db/catalog.js";
import { DriveClient } from "../drive/client.js";
import { hexToBytes, md5Hex } from "../util/crypto.js";
import {
  cleanupOrphanDriveBlob,
  extractObjectHeaders,
  uploadAndVerifyStream,
} from "./objects.js";
import {
  completeMultipartUploadXml,
  initiateMultipartUploadXml,
  listMultipartUploadsXml,
  listPartsXml,
  parseCompleteMultipartUploadXml,
  quotedEtag,
  s3ErrorResponse,
  xmlResponse,
} from "./xml.js";

export const MIN_MULTIPART_PART_BYTES = 5 * 1024 * 1024;

export async function handleCreateMultipartUpload(params: {
  request: Request;
  catalog: Catalog;
  bucket: string;
  key: string;
  requestId: string;
  now?: number;
}): Promise<Response> {
  const { request, catalog, bucket, key, requestId } = params;
  const now = params.now ?? Date.now();
  const resource = `/${bucket}/${key}?uploads`;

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

  const uploadId = crypto.randomUUID();
  const headers = extractObjectHeaders(request);
  await catalog.createMultipartUpload({
    uploadId,
    bucket,
    key,
    headers,
    now,
  });

  return xmlResponse(initiateMultipartUploadXml(bucket, key, uploadId), 200, {
    "x-amz-request-id": requestId,
  });
}

export async function handleUploadPart(params: {
  request: Request;
  catalog: Catalog;
  drive: DriveClient;
  bucket: string;
  key: string;
  uploadId: string;
  partNumberRaw: string | null;
  payloadHash: string;
  requestId: string;
  now?: number;
}): Promise<Response> {
  const {
    request,
    catalog,
    drive,
    bucket,
    key,
    uploadId,
    partNumberRaw,
    payloadHash,
    requestId,
  } = params;
  const now = params.now ?? Date.now();
  const resource = `/${bucket}/${key}`;

  const partNumber = Number(partNumberRaw);
  if (!partNumberRaw || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return s3ErrorResponse({
      code: "InvalidArgument",
      message: "Part number must be an integer between 1 and 10000.",
      status: 400,
      resource,
      requestId,
    });
  }

  const upload = await catalog.getMultipartUpload(bucket, key, uploadId);
  if (!upload || upload.state !== "open") {
    return s3ErrorResponse({
      code: "NoSuchUpload",
      message: "The specified upload does not exist. The upload ID may be invalid, or the upload may have been aborted or completed.",
      status: 404,
      resource,
      requestId,
    });
  }

  const blobId = crypto.randomUUID();
  const streamed = await uploadAndVerifyStream({
    request,
    drive,
    catalog,
    payloadHash,
    blobId,
    resource,
    requestId,
    now,
  });
  if (!streamed.ok) {
    return streamed.response;
  }

  // Ensure even a 0-byte part has a backing blobs row for FK integrity.
  const blob =
    streamed.blob ??
    (await drive.uploadBlob({
      blobId,
      body: new Uint8Array(0),
      contentLength: 0,
    }));

  try {
    await catalog.commitMultipartPart({
      uploadId,
      partNumber,
      blob: {
        id: blobId,
        driveFileId: blob.id,
        size: blob.size,
        md5: blob.md5Checksum,
        sha256: blob.sha256Checksum,
      },
      now,
    });
  } catch (err) {
    await cleanupOrphanDriveBlob(drive, catalog, blobId, blob, now);
    throw err;
  }

  return new Response(null, {
    status: 200,
    headers: {
      ETag: quotedEtag(blob.md5Checksum),
      "x-amz-request-id": requestId,
    },
  });
}

export async function completeMultipartUpload(params: {
  catalog: Catalog;
  bucket: string;
  key: string;
  uploadId: string;
  requestedParts: Array<{ partNumber: number; etag: string }>;
  now: number;
}): Promise<
  | { ok: true; etag: string; totalSize: number }
  | { ok: false; reason: "missing" | "busy" | "invalid_part" | "too_small"; partNumber?: number }
> {
  const { catalog, bucket, key, uploadId, requestedParts, now } = params;
  const lock = await catalog.acquireMultipartCompleteLock(bucket, key, uploadId, now);
  if (lock.status !== "acquired") {
    return { ok: false, reason: lock.status };
  }

  let committed = false;
  try {
    const storedParts = await catalog.listMultipartParts(uploadId);
    const byNumber = new Map(storedParts.map((p) => [p.part_number, p]));

    let totalSize = 0;
    const selectedParts: Array<{
      partNumber: number;
      blobId: string;
      byteOffset: number;
      byteLength: number;
    }> = [];
    const selectedBlobIds = new Set<string>();
    const md5Concat = new Uint8Array(requestedParts.length * 16);

    for (let i = 0; i < requestedParts.length; i++) {
      const reqPart = requestedParts[i]!;
      const cleanEtag = reqPart.etag.replace(/^"+|"+$/g, "").toLowerCase();
      const stored = byNumber.get(reqPart.partNumber);
      if (!stored || stored.etag.toLowerCase() !== cleanEtag) {
        return { ok: false, reason: "invalid_part", partNumber: reqPart.partNumber };
      }

      if (i < requestedParts.length - 1 && stored.size < MIN_MULTIPART_PART_BYTES) {
        return { ok: false, reason: "too_small", partNumber: reqPart.partNumber };
      }

      selectedParts.push({
        partNumber: reqPart.partNumber,
        blobId: stored.blob_id,
        byteOffset: totalSize,
        byteLength: stored.size,
      });
      selectedBlobIds.add(stored.blob_id);
      md5Concat.set(hexToBytes(stored.etag), i * 16);
      totalSize += stored.size;
    }

    const unselectedBlobIds = storedParts
      .map((p) => p.blob_id)
      .filter((id) => !selectedBlobIds.has(id));

    const multipartEtag = `${md5Hex(md5Concat)}-${selectedParts.length}`;

    await catalog.commitCompleteMultipartUpload({
      upload: lock.upload,
      newVersionId: crypto.randomUUID(),
      totalSize,
      multipartEtag,
      selectedParts,
      unselectedBlobIds,
      now,
    });
    committed = true;

    return { ok: true, etag: multipartEtag, totalSize };
  } finally {
    if (!committed) {
      await catalog.releaseMultipartCompleteLock(uploadId).catch(() => {});
    }
  }
}

export async function handleCompleteMultipartUpload(params: {
  request: Request;
  url: URL;
  catalog: Catalog;
  bucket: string;
  key: string;
  uploadId: string;
  requestId: string;
  now?: number;
}): Promise<Response> {
  const { request, url, catalog, bucket, key, uploadId, requestId } = params;
  const now = params.now ?? Date.now();
  const resource = `/${bucket}/${key}`;

  const xmlText = await request.text();
  const requestedParts = parseCompleteMultipartUploadXml(xmlText);
  if (!requestedParts) {
    return s3ErrorResponse({
      code: "MalformedXML",
      message: "The XML you provided was not well-formed or did not validate against our published schema.",
      status: 400,
      resource,
      requestId,
    });
  }

  let prevPartNum = 0;
  for (const p of requestedParts) {
    if (p.partNumber <= prevPartNum) {
      return s3ErrorResponse({
        code: "InvalidPartOrder",
        message: "The list of parts was not in ascending order. Parts must be ordered by part number.",
        status: 400,
        resource,
        requestId,
      });
    }
    prevPartNum = p.partNumber;
  }

  const result = await completeMultipartUpload({
    catalog,
    bucket,
    key,
    uploadId,
    requestedParts,
    now,
  });

  if (!result.ok) {
    switch (result.reason) {
      case "missing":
        return s3ErrorResponse({
          code: "NoSuchUpload",
          message: "The specified upload does not exist.",
          status: 404,
          resource,
          requestId,
        });
      case "busy":
        return s3ErrorResponse({
          code: "OperationAborted",
          message: "A conflicting conditional operation is currently in progress against this resource. Please try again.",
          status: 409,
          resource,
          requestId,
        });
      case "invalid_part":
        return s3ErrorResponse({
          code: "InvalidPart",
          message: "One or more of the specified parts could not be found. The part may not have been uploaded, or the specified entity tag may not match the part's entity tag.",
          status: 400,
          resource,
          requestId,
        });
      case "too_small":
        return s3ErrorResponse({
          code: "EntityTooSmall",
          message: "Your proposed upload is smaller than the minimum allowed size.",
          status: 400,
          resource,
          requestId,
        });
    }
  }

  return xmlResponse(
    completeMultipartUploadXml({
      location: `${url.origin}/${bucket}/${key}`,
      bucket,
      key,
      etag: result.etag,
    }),
    200,
    {
      ETag: quotedEtag(result.etag),
      "x-amz-request-id": requestId,
    },
  );
}

export async function handleAbortMultipartUpload(params: {
  catalog: Catalog;
  bucket: string;
  key: string;
  uploadId: string;
  requestId: string;
  now?: number;
}): Promise<Response> {
  const { catalog, bucket, key, uploadId, requestId } = params;
  const now = params.now ?? Date.now();
  const resource = `/${bucket}/${key}`;

  const upload = await catalog.getMultipartUpload(bucket, key, uploadId);
  if (!upload || upload.state === "aborted") {
    return s3ErrorResponse({
      code: "NoSuchUpload",
      message: "The specified upload does not exist.",
      status: 404,
      resource,
      requestId,
    });
  }
  if (upload.state === "completing") {
    return s3ErrorResponse({
      code: "OperationAborted",
      message: "Cannot abort a multipart upload that is currently completing.",
      status: 409,
      resource,
      requestId,
    });
  }

  await catalog.abortMultipartUpload(uploadId, now);
  return new Response(null, {
    status: 204,
    headers: { "x-amz-request-id": requestId },
  });
}

export async function handleListParts(params: {
  url: URL;
  catalog: Catalog;
  bucket: string;
  key: string;
  uploadId: string;
  requestId: string;
}): Promise<Response> {
  const { url, catalog, bucket, key, uploadId, requestId } = params;
  const resource = `/${bucket}/${key}`;

  const upload = await catalog.getMultipartUpload(bucket, key, uploadId);
  if (!upload || upload.state !== "open") {
    return s3ErrorResponse({
      code: "NoSuchUpload",
      message: "The specified upload does not exist.",
      status: 404,
      resource,
      requestId,
    });
  }

  const marker = Math.max(
    0,
    Number.parseInt(url.searchParams.get("part-number-marker") ?? "0", 10) || 0,
  );
  const maxParts = Math.max(
    1,
    Math.min(1000, Number.parseInt(url.searchParams.get("max-parts") ?? "1000", 10) || 1000),
  );

  const allParts = await catalog.listMultipartParts(uploadId);
  const filtered = allParts.filter((p) => p.part_number > marker);
  const isTruncated = filtered.length > maxParts;
  const page = isTruncated ? filtered.slice(0, maxParts) : filtered;
  const last = page[page.length - 1];

  return xmlResponse(
    listPartsXml({
      bucket,
      key,
      uploadId,
      partNumberMarker: marker,
      maxParts,
      isTruncated,
      nextPartNumberMarker: isTruncated && last ? last.part_number : undefined,
      parts: page,
    }),
    200,
    { "x-amz-request-id": requestId },
  );
}

export async function handleListMultipartUploads(params: {
  url: URL;
  catalog: Catalog;
  bucket: string;
  requestId: string;
}): Promise<Response> {
  const { url, catalog, bucket, requestId } = params;
  const bucketRow = await catalog.getBucket(bucket);
  if (!bucketRow) {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified bucket does not exist.",
      status: 404,
      resource: `/${bucket}`,
      requestId,
    });
  }

  const prefix = url.searchParams.get("prefix") ?? "";
  const keyMarker = url.searchParams.get("key-marker") ?? "";
  const uploadIdMarker = url.searchParams.get("upload-id-marker") ?? "";
  const maxUploads = Math.max(
    1,
    Math.min(1000, Number.parseInt(url.searchParams.get("max-uploads") ?? "1000", 10) || 1000),
  );

  const res = await catalog.listMultipartUploads({
    bucket,
    prefix,
    keyMarker: keyMarker || undefined,
    uploadIdMarker: uploadIdMarker || undefined,
    maxUploads,
  });

  return xmlResponse(
    listMultipartUploadsXml({
      bucket,
      prefix,
      keyMarker,
      uploadIdMarker,
      maxUploads,
      isTruncated: res.isTruncated,
      uploads: res.uploads,
    }),
    200,
    { "x-amz-request-id": requestId },
  );
}
