import { Catalog } from "../db/catalog.js";
import {
  bucketLocationXml,
  listBucketsXml,
  s3ErrorResponse,
  xmlResponse,
} from "./xml.js";

const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

export function isValidBucketName(name: string): boolean {
  if (!BUCKET_NAME_RE.test(name)) {
    return false;
  }
  if (name.includes("..") || name.includes(".-") || name.includes("-.")) {
    return false;
  }
  if (IPV4_RE.test(name)) {
    return false;
  }
  return true;
}

export async function handleListBuckets(
  catalog: Catalog,
  requestId: string,
): Promise<Response> {
  const buckets = await catalog.listBuckets();
  return xmlResponse(listBucketsXml(buckets), 200, {
    "x-amz-request-id": requestId,
  });
}

export async function handleCreateBucket(
  catalog: Catalog,
  bucket: string,
  requestId: string,
  now = Date.now(),
): Promise<Response> {
  if (!isValidBucketName(bucket)) {
    return s3ErrorResponse({
      code: "InvalidBucketName",
      message: "The specified bucket is not valid.",
      status: 400,
      resource: `/${bucket}`,
      requestId,
    });
  }
  await catalog.createBucket(bucket, now);
  return new Response(null, {
    status: 200,
    headers: {
      Location: `/${bucket}`,
      "x-amz-request-id": requestId,
    },
  });
}

export async function handleHeadBucket(
  catalog: Catalog,
  bucket: string,
  requestId: string,
  s3Region: string,
): Promise<Response> {
  const row = await catalog.getBucket(bucket);
  if (!row) {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified bucket does not exist.",
      status: 404,
      resource: `/${bucket}`,
      requestId,
      isHead: true,
    });
  }
  return new Response(null, {
    status: 200,
    headers: {
      "x-amz-bucket-region": s3Region,
      "x-amz-request-id": requestId,
    },
  });
}

export async function handleGetBucketLocation(
  catalog: Catalog,
  bucket: string,
  requestId: string,
  s3Region: string,
): Promise<Response> {
  const row = await catalog.getBucket(bucket);
  if (!row) {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified bucket does not exist.",
      status: 404,
      resource: `/${bucket}`,
      requestId,
    });
  }
  return xmlResponse(bucketLocationXml(s3Region), 200, {
    "x-amz-request-id": requestId,
  });
}

export async function handleDeleteBucket(
  catalog: Catalog,
  bucket: string,
  requestId: string,
): Promise<Response> {
  const res = await catalog.deleteBucketIfEmpty(bucket);
  if (res === "not_found") {
    return s3ErrorResponse({
      code: "NoSuchBucket",
      message: "The specified bucket does not exist.",
      status: 404,
      resource: `/${bucket}`,
      requestId,
    });
  }
  if (res === "not_empty") {
    return s3ErrorResponse({
      code: "BucketNotEmpty",
      message: "The bucket you tried to delete is not empty.",
      status: 409,
      resource: `/${bucket}`,
      requestId,
    });
  }
  return new Response(null, {
    status: 204,
    headers: { "x-amz-request-id": requestId },
  });
}
