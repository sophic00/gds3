import { verifySigV4 } from "./auth/sigv4.js";
import { Catalog } from "./db/catalog.js";
import { DriveClient } from "./drive/client.js";
import { GoogleTokenProvider } from "./drive/token.js";
import { parseConfig, type Env } from "./env.js";
import { runCatalogBackup } from "./maintenance/backup.js";
import { runGc, runOrphanSweep } from "./maintenance/gc.js";
import { runIntegrityScrub } from "./maintenance/scrub.js";
import { handleUiApi } from "./ui/api.js";
import { buildUiHtmlResponse } from "./ui/html.js";
import {
  handleCreateBucket,
  handleDeleteBucket,
  handleGetBucketLocation,
  handleHeadBucket,
  handleListBuckets,
} from "./s3/buckets.js";
import {
  handleAbortMultipartUpload,
  handleCompleteMultipartUpload,
  handleCreateMultipartUpload,
  handleListMultipartUploads,
  handleListParts,
  handleUploadPart,
} from "./s3/multipart.js";
import {
  handleCopyObject,
  handleDeleteObject,
  handleDeleteObjects,
  handleHeadOrGetObject,
  handleListObjects,
  handlePutObject,
} from "./s3/objects.js";
import { s3ErrorResponse } from "./s3/xml.js";

function makeDriveClient(env: Env) {
  const cfg = parseConfig(env);
  const tokenProvider = new GoogleTokenProvider({
    tokenUrl: cfg.gdriveTokenUrl,
    clientId: cfg.gdriveClientId,
    clientSecret: cfg.gdriveClientSecret,
    refreshToken: cfg.gdriveRefreshToken,
  });
  return {
    cfg,
    drive: new DriveClient(tokenProvider, cfg.gdriveRootFolderId, cfg.gdriveApiBase),
  };
}

function parseS3Path(pathname: string): { bucket: string; key: string } | null {
  const trimmed = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  if (!trimmed) {
    return { bucket: "", key: "" };
  }
  const slashIdx = trimmed.indexOf("/");
  try {
    if (slashIdx === -1) {
      return { bucket: decodeURIComponent(trimmed), key: "" };
    }
    const rawBucket = trimmed.slice(0, slashIdx);
    const rawKey = trimmed.slice(slashIdx + 1);
    return {
      bucket: decodeURIComponent(rawBucket),
      key: decodeURIComponent(rawKey),
    };
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const requestId = crypto.randomUUID();
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (url.pathname === "/_ui" || url.pathname === "/_ui/") {
      return buildUiHtmlResponse(url.protocol === "https:");
    }
    if (url.pathname.startsWith("/_ui/api/")) {
      const { cfg, drive } = makeDriveClient(env);
      return handleUiApi({ request, url, env, config: cfg, drive });
    }
    if (url.pathname.startsWith("/_ui/")) {
      return new Response("Not Found", { status: 404 });
    }

    if (
      url.pathname === "/" &&
      (method === "GET" || method === "HEAD") &&
      !request.headers.has("Authorization") &&
      !url.searchParams.has("X-Amz-Algorithm")
    ) {
      return new Response(null, {
        status: 302,
        headers: { Location: "/_ui" },
      });
    }

    const { cfg, drive } = makeDriveClient(env);
    const auth = await verifySigV4(request, cfg.s3AccessKeys);
    if (!auth.ok) {
      return s3ErrorResponse({
        code: auth.code,
        message: auth.message,
        status: auth.status,
        resource: url.pathname,
        requestId,
        isHead: method === "HEAD",
      });
    }

    const parsed = parseS3Path(url.pathname);
    if (!parsed) {
      return s3ErrorResponse({
        code: "InvalidURI",
        message: "Couldn't parse the specified URI.",
        status: 400,
        resource: url.pathname,
        requestId,
        isHead: method === "HEAD",
      });
    }

    const catalog = new Catalog(env.DB);
    const { bucket, key } = parsed;
    const methodNotAllowed = () =>
      s3ErrorResponse({
        code: "MethodNotAllowed",
        message: "The specified method is not allowed against this resource.",
        status: 405,
        resource: url.pathname,
        requestId,
        isHead: method === "HEAD",
      });

    if (!bucket) {
      if (method === "GET") {
        return handleListBuckets(catalog, requestId);
      }
      return methodNotAllowed();
    }

    if (!key) {
      if (method === "GET") {
        if (url.searchParams.has("uploads")) {
          return handleListMultipartUploads({ url, catalog, bucket, requestId });
        }
        if (url.searchParams.has("location")) {
          return handleGetBucketLocation(catalog, bucket, requestId, cfg.s3Region);
        }
        return handleListObjects({ url, catalog, bucket, requestId });
      }
      if (method === "HEAD") {
        return handleHeadBucket(catalog, bucket, requestId, cfg.s3Region);
      }
      if (method === "PUT") {
        return handleCreateBucket(catalog, bucket, requestId);
      }
      if (method === "DELETE") {
        return handleDeleteBucket(catalog, bucket, requestId);
      }
      if (method === "POST" && url.searchParams.has("delete")) {
        return handleDeleteObjects({ request, catalog, bucket, requestId });
      }
      return methodNotAllowed();
    }

    const uploadId = url.searchParams.get("uploadId");

    if (method === "POST") {
      if (url.searchParams.has("uploads")) {
        return handleCreateMultipartUpload({
          request,
          catalog,
          bucket,
          key,
          requestId,
        });
      }
      if (uploadId) {
        return handleCompleteMultipartUpload({
          request,
          url,
          catalog,
          bucket,
          key,
          uploadId,
          requestId,
        });
      }
    }

    if (method === "PUT") {
      if (uploadId) {
        if (request.headers.has("x-amz-copy-source")) {
          return s3ErrorResponse({
            code: "NotImplemented",
            message: "UploadPartCopy is not implemented in v1.",
            status: 501,
            resource: url.pathname,
            requestId,
          });
        }
        return handleUploadPart({
          request,
          catalog,
          drive,
          bucket,
          key,
          uploadId,
          partNumberRaw: url.searchParams.get("partNumber"),
          payloadHash: auth.payloadHash,
          requestId,
        });
      }
      if (request.headers.has("x-amz-copy-source")) {
        return handleCopyObject({
          request,
          catalog,
          destBucket: bucket,
          destKey: key,
          requestId,
        });
      }
      return handlePutObject({
        request,
        catalog,
        drive,
        bucket,
        key,
        payloadHash: auth.payloadHash,
        requestId,
      });
    }

    if (method === "GET" && uploadId) {
      return handleListParts({ url, catalog, bucket, key, uploadId, requestId });
    }

    if (method === "GET" || method === "HEAD") {
      return handleHeadOrGetObject({
        request,
        catalog,
        drive,
        bucket,
        key,
        isHead: method === "HEAD",
        maxChunksPerGet: cfg.maxChunksPerGet,
        requestId,
      });
    }

    if (method === "DELETE") {
      if (uploadId) {
        return handleAbortMultipartUpload({
          catalog,
          bucket,
          key,
          uploadId,
          requestId,
        });
      }
      return handleDeleteObject({ catalog, bucket, key, requestId });
    }

    return methodNotAllowed();
  },

  async scheduled(
    controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    const nowMs = controller.scheduledTime || Date.now();
    const { cfg, drive } = makeDriveClient(env);

    if (controller.cron === "0 3 * * *") {
      await runCatalogBackup(env.DB, drive, nowMs);
      await runIntegrityScrub(env.DB, drive, nowMs);
      await runOrphanSweep(env.DB, drive, cfg.gdriveRootFolderId, nowMs);
      return;
    }

    await runGc(env.DB, drive, nowMs);
  },
};
