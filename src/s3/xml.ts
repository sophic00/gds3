import type { BucketRow, MultipartPartRow, MultipartUploadRow, ObjectRow } from "../db/catalog.js";

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n';
const S3_NS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

export function isoDate(ms: number): string {
  return new Date(ms).toISOString();
}

export function quotedEtag(etag: string): string {
  const clean = etag.replace(/^"+|"+$/g, "");
  return `"${clean}"`;
}

export function xmlResponse(xmlBody: string, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/xml; charset=utf-8");
  return new Response(xmlBody, { status, headers });
}

export function s3ErrorResponse(params: {
  code: string;
  message: string;
  status: number;
  resource: string;
  requestId: string;
  isHead?: boolean;
  extraHeaders?: HeadersInit;
}): Response {
  const headers = new Headers(params.extraHeaders);
  headers.set("Content-Type", "application/xml; charset=utf-8");
  headers.set("x-amz-request-id", params.requestId);

  if (params.isHead) {
    return new Response(null, { status: params.status, headers });
  }

  const body =
    XML_HEADER +
    `<Error>\n` +
    `  <Code>${xmlEscape(params.code)}</Code>\n` +
    `  <Message>${xmlEscape(params.message)}</Message>\n` +
    `  <Resource>${xmlEscape(params.resource)}</Resource>\n` +
    `  <RequestId>${xmlEscape(params.requestId)}</RequestId>\n` +
    `</Error>`;

  return new Response(body, { status: params.status, headers });
}

export function listBucketsXml(buckets: BucketRow[]): string {
  const bucketItems = buckets
    .map(
      (b) =>
        `    <Bucket>\n` +
        `      <Name>${xmlEscape(b.name)}</Name>\n` +
        `      <CreationDate>${isoDate(b.created_at)}</CreationDate>\n` +
        `    </Bucket>`,
    )
    .join("\n");

  return (
    XML_HEADER +
    `<ListAllMyBucketsResult ${S3_NS}>\n` +
    `  <Owner>\n` +
    `    <ID>gds3</ID>\n` +
    `    <DisplayName>gds3</DisplayName>\n` +
    `  </Owner>\n` +
    `  <Buckets>\n` +
    (bucketItems ? `${bucketItems}\n` : "") +
    `  </Buckets>\n` +
    `</ListAllMyBucketsResult>`
  );
}

export function bucketLocationXml(region: string): string {
  const constraint = region === "us-east-1" ? "" : xmlEscape(region);
  return `${XML_HEADER}<LocationConstraint ${S3_NS}>${constraint}</LocationConstraint>`;
}

function renderContentsXml(contents: ObjectRow[]): string {
  return contents
    .map(
      (o) =>
        `  <Contents>\n` +
        `    <Key>${xmlEscape(o.key)}</Key>\n` +
        `    <LastModified>${isoDate(o.created_at)}</LastModified>\n` +
        `    <ETag>${xmlEscape(quotedEtag(o.etag))}</ETag>\n` +
        `    <Size>${o.size}</Size>\n` +
        `    <StorageClass>STANDARD</StorageClass>\n` +
        `  </Contents>`,
    )
    .join("\n");
}

function renderCommonPrefixesXml(commonPrefixes: string[]): string {
  return commonPrefixes
    .map(
      (p) =>
        `  <CommonPrefixes>\n` +
        `    <Prefix>${xmlEscape(p)}</Prefix>\n` +
        `  </CommonPrefixes>`,
    )
    .join("\n");
}

export function listObjectsV2Xml(params: {
  bucket: string;
  prefix: string;
  delimiter: string;
  maxKeys: number;
  startAfter?: string;
  continuationToken?: string;
  nextContinuationToken?: string;
  isTruncated: boolean;
  contents: ObjectRow[];
  commonPrefixes: string[];
}): string {
  const keyCount = params.contents.length + params.commonPrefixes.length;
  const contentBlocks = renderContentsXml(params.contents);
  const prefixBlocks = renderCommonPrefixesXml(params.commonPrefixes);

  return (
    XML_HEADER +
    `<ListBucketResult ${S3_NS}>\n` +
    `  <Name>${xmlEscape(params.bucket)}</Name>\n` +
    `  <Prefix>${xmlEscape(params.prefix)}</Prefix>\n` +
    (params.delimiter ? `  <Delimiter>${xmlEscape(params.delimiter)}</Delimiter>\n` : "") +
    (params.startAfter ? `  <StartAfter>${xmlEscape(params.startAfter)}</StartAfter>\n` : "") +
    (params.continuationToken
      ? `  <ContinuationToken>${xmlEscape(params.continuationToken)}</ContinuationToken>\n`
      : "") +
    (params.nextContinuationToken
      ? `  <NextContinuationToken>${xmlEscape(params.nextContinuationToken)}</NextContinuationToken>\n`
      : "") +
    `  <KeyCount>${keyCount}</KeyCount>\n` +
    `  <MaxKeys>${params.maxKeys}</MaxKeys>\n` +
    `  <IsTruncated>${params.isTruncated ? "true" : "false"}</IsTruncated>\n` +
    (contentBlocks ? `${contentBlocks}\n` : "") +
    (prefixBlocks ? `${prefixBlocks}\n` : "") +
    `</ListBucketResult>`
  );
}

export function listObjectsV1Xml(params: {
  bucket: string;
  prefix: string;
  delimiter: string;
  maxKeys: number;
  marker?: string;
  nextMarker?: string;
  isTruncated: boolean;
  contents: ObjectRow[];
  commonPrefixes: string[];
}): string {
  const contentBlocks = renderContentsXml(params.contents);
  const prefixBlocks = renderCommonPrefixesXml(params.commonPrefixes);

  return (
    XML_HEADER +
    `<ListBucketResult ${S3_NS}>\n` +
    `  <Name>${xmlEscape(params.bucket)}</Name>\n` +
    `  <Prefix>${xmlEscape(params.prefix)}</Prefix>\n` +
    `  <Marker>${xmlEscape(params.marker ?? "")}</Marker>\n` +
    (params.isTruncated && params.delimiter && params.nextMarker
      ? `  <NextMarker>${xmlEscape(params.nextMarker)}</NextMarker>\n`
      : "") +
    (params.delimiter ? `  <Delimiter>${xmlEscape(params.delimiter)}</Delimiter>\n` : "") +
    `  <MaxKeys>${params.maxKeys}</MaxKeys>\n` +
    `  <IsTruncated>${params.isTruncated ? "true" : "false"}</IsTruncated>\n` +
    (contentBlocks ? `${contentBlocks}\n` : "") +
    (prefixBlocks ? `${prefixBlocks}\n` : "") +
    `</ListBucketResult>`
  );
}

export function copyObjectResultXml(etag: string, lastModifiedMs: number): string {
  return (
    XML_HEADER +
    `<CopyObjectResult ${S3_NS}>\n` +
    `  <LastModified>${isoDate(lastModifiedMs)}</LastModified>\n` +
    `  <ETag>${xmlEscape(quotedEtag(etag))}</ETag>\n` +
    `</CopyObjectResult>`
  );
}

export function deleteObjectsResultXml(deletedKeys: string[], quiet: boolean): string {
  if (quiet) {
    return `${XML_HEADER}<DeleteResult ${S3_NS}/>`;
  }
  const blocks = deletedKeys
    .map((k) => `  <Deleted>\n    <Key>${xmlEscape(k)}</Key>\n  </Deleted>`)
    .join("\n");
  return (
    XML_HEADER +
    `<DeleteResult ${S3_NS}>\n` +
    (blocks ? `${blocks}\n` : "") +
    `</DeleteResult>`
  );
}

export function initiateMultipartUploadXml(
  bucket: string,
  key: string,
  uploadId: string,
): string {
  return (
    XML_HEADER +
    `<InitiateMultipartUploadResult ${S3_NS}>\n` +
    `  <Bucket>${xmlEscape(bucket)}</Bucket>\n` +
    `  <Key>${xmlEscape(key)}</Key>\n` +
    `  <UploadId>${xmlEscape(uploadId)}</UploadId>\n` +
    `</InitiateMultipartUploadResult>`
  );
}

export function completeMultipartUploadXml(params: {
  location: string;
  bucket: string;
  key: string;
  etag: string;
}): string {
  return (
    XML_HEADER +
    `<CompleteMultipartUploadResult ${S3_NS}>\n` +
    `  <Location>${xmlEscape(params.location)}</Location>\n` +
    `  <Bucket>${xmlEscape(params.bucket)}</Bucket>\n` +
    `  <Key>${xmlEscape(params.key)}</Key>\n` +
    `  <ETag>${xmlEscape(quotedEtag(params.etag))}</ETag>\n` +
    `</CompleteMultipartUploadResult>`
  );
}

export function listPartsXml(params: {
  bucket: string;
  key: string;
  uploadId: string;
  partNumberMarker: number;
  maxParts: number;
  isTruncated: boolean;
  nextPartNumberMarker?: number;
  parts: MultipartPartRow[];
}): string {
  const partBlocks = params.parts
    .map(
      (p) =>
        `  <Part>\n` +
        `    <PartNumber>${p.part_number}</PartNumber>\n` +
        `    <LastModified>${isoDate(p.uploaded_at)}</LastModified>\n` +
        `    <ETag>${xmlEscape(quotedEtag(p.etag))}</ETag>\n` +
        `    <Size>${p.size}</Size>\n` +
        `  </Part>`,
    )
    .join("\n");

  return (
    XML_HEADER +
    `<ListPartsResult ${S3_NS}>\n` +
    `  <Bucket>${xmlEscape(params.bucket)}</Bucket>\n` +
    `  <Key>${xmlEscape(params.key)}</Key>\n` +
    `  <UploadId>${xmlEscape(params.uploadId)}</UploadId>\n` +
    `  <PartNumberMarker>${params.partNumberMarker}</PartNumberMarker>\n` +
    (params.nextPartNumberMarker !== undefined
      ? `  <NextPartNumberMarker>${params.nextPartNumberMarker}</NextPartNumberMarker>\n`
      : "") +
    `  <MaxParts>${params.maxParts}</MaxParts>\n` +
    `  <IsTruncated>${params.isTruncated ? "true" : "false"}</IsTruncated>\n` +
    (partBlocks ? `${partBlocks}\n` : "") +
    `</ListPartsResult>`
  );
}

export function listMultipartUploadsXml(params: {
  bucket: string;
  prefix: string;
  keyMarker: string;
  uploadIdMarker: string;
  maxUploads: number;
  isTruncated: boolean;
  uploads: MultipartUploadRow[];
}): string {
  const last = params.uploads[params.uploads.length - 1];
  const uploadBlocks = params.uploads
    .map(
      (u) =>
        `  <Upload>\n` +
        `    <Key>${xmlEscape(u.key)}</Key>\n` +
        `    <UploadId>${xmlEscape(u.upload_id)}</UploadId>\n` +
        `    <StorageClass>STANDARD</StorageClass>\n` +
        `    <Initiated>${isoDate(u.created_at)}</Initiated>\n` +
        `  </Upload>`,
    )
    .join("\n");

  return (
    XML_HEADER +
    `<ListMultipartUploadsResult ${S3_NS}>\n` +
    `  <Bucket>${xmlEscape(params.bucket)}</Bucket>\n` +
    `  <KeyMarker>${xmlEscape(params.keyMarker)}</KeyMarker>\n` +
    `  <UploadIdMarker>${xmlEscape(params.uploadIdMarker)}</UploadIdMarker>\n` +
    (params.isTruncated && last
      ? `  <NextKeyMarker>${xmlEscape(last.key)}</NextKeyMarker>\n` +
        `  <NextUploadIdMarker>${xmlEscape(last.upload_id)}</NextUploadIdMarker>\n`
      : "") +
    (params.prefix ? `  <Prefix>${xmlEscape(params.prefix)}</Prefix>\n` : "") +
    `  <MaxUploads>${params.maxUploads}</MaxUploads>\n` +
    `  <IsTruncated>${params.isTruncated ? "true" : "false"}</IsTruncated>\n` +
    (uploadBlocks ? `${uploadBlocks}\n` : "") +
    `</ListMultipartUploadsResult>`
  );
}

function findTag(
  xml: string,
  tagName: string,
  fromPos: number,
): { content: string; nextPos: number } | null {
  const openTag = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  let pos = fromPos;
  while (pos < xml.length) {
    const start = xml.indexOf(openTag, pos);
    if (start === -1) return null;
    const afterName = xml[start + openTag.length];
    if (afterName !== ">" && afterName !== " " && afterName !== "\t" && afterName !== "\n" && afterName !== "\r") {
      pos = start + openTag.length;
      continue;
    }
    const gt = xml.indexOf(">", start);
    if (gt === -1) return null;
    const end = xml.indexOf(closeTag, gt + 1);
    if (end === -1) return null;
    return { content: xml.slice(gt + 1, end), nextPos: end + closeTag.length };
  }
  return null;
}

function extractTag(block: string, tagName: string): string | null {
  const found = findTag(block, tagName, 0);
  return found ? xmlUnescape(found.content) : null;
}

function extractBlocks(xml: string, tagName: string): string[] {
  const blocks: string[] = [];
  let pos = 0;
  while (pos < xml.length) {
    const found = findTag(xml, tagName, pos);
    if (!found) break;
    blocks.push(found.content);
    pos = found.nextPos;
  }
  return blocks;
}

export function parseDeleteObjectsXml(xml: string): { quiet: boolean; keys: string[] } | null {
  if (!xml.includes("<Delete")) {
    return null;
  }
  const quietRaw = extractTag(xml, "Quiet");
  const quiet = quietRaw?.trim().toLowerCase() === "true";
  const objBlocks = extractBlocks(xml, "Object");
  const keys: string[] = [];
  for (const block of objBlocks) {
    const k = extractTag(block, "Key");
    if (k === null || k === "") {
      return null;
    }
    keys.push(k);
  }
  return { quiet, keys };
}

export function parseCompleteMultipartUploadXml(
  xml: string,
): Array<{ partNumber: number; etag: string }> | null {
  if (!xml.includes("<CompleteMultipartUpload")) {
    return null;
  }
  const partBlocks = extractBlocks(xml, "Part");
  if (partBlocks.length === 0) {
    return null;
  }
  const parts: Array<{ partNumber: number; etag: string }> = [];
  for (const block of partBlocks) {
    const pnStr = extractTag(block, "PartNumber");
    const etagStr = extractTag(block, "ETag");
    if (!pnStr || !etagStr) {
      return null;
    }
    const pn = Number.parseInt(pnStr.trim(), 10);
    if (!Number.isInteger(pn) || pn < 1 || pn > 10000) {
      return null;
    }
    const cleanEtag = etagStr.trim().replace(/^"+|"+$/g, "").toLowerCase();
    parts.push({ partNumber: pn, etag: cleanEtag });
  }
  return parts;
}
