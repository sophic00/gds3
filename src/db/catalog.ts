import { EMPTY_MD5_HEX, base64UrlDecode, base64UrlEncode } from "../util/crypto.js";

export const OBJECT_GC_GRACE_MS = 600_000;
export const MULTIPART_GC_GRACE_MS = 60_000;
export const MULTIPART_EXPIRY_MS = 24 * 60 * 60 * 1000;

const MAX_INSERT_PART_ROWS = 16; // 16 * 5 = 80 params (< 100 D1 limit)
const MAX_IN_PARAMS = 80;

export interface BucketRow {
  name: string;
  created_at: number;
}

export interface BucketStatsRow {
  name: string;
  created_at: number;
  object_count: number;
  total_bytes: number;
}

export interface BlobRow {
  id: string;
  drive_file_id: string;
  size: number;
  md5: string;
  sha256: string;
  created_at: number;
  gc_after: number | null;
}

export interface ObjectRow {
  bucket: string;
  key: string;
  version_id: string;
  size: number;
  etag: string;
  content_type: string;
  content_encoding: string | null;
  content_disposition: string | null;
  cache_control: string | null;
  user_metadata: string;
  is_multipart: number;
  part_count: number;
  created_at: number;
}

export interface ObjectPartWithDrive {
  part_number: number;
  blob_id: string;
  byte_offset: number;
  byte_length: number;
  drive_file_id: string;
  md5: string;
  sha256: string;
}

export interface MultipartUploadRow {
  upload_id: string;
  bucket: string;
  key: string;
  content_type: string;
  content_encoding: string | null;
  content_disposition: string | null;
  cache_control: string | null;
  user_metadata: string;
  state: "open" | "completing" | "aborted";
  completing_at: number | null;
  created_at: number;
  expires_at: number;
}

export interface MultipartPartRow {
  upload_id: string;
  part_number: number;
  blob_id: string;
  size: number;
  etag: string;
  uploaded_at: number;
}

export interface ObjectHeadersInput {
  contentType: string;
  contentEncoding: string | null;
  contentDisposition: string | null;
  cacheControl: string | null;
  userMetadata: Record<string, string>;
}

/**
 * Returns the tightest UTF-8 lexicographic exclusive upper bound for `prefix`,
 * or `null` if no string in UTF-8 can be strictly greater than all keys starting
 * with `prefix`. Handles BMP, supplementary planes, and skips UTF-16 surrogates.
 */
export function nextPrefixUpperBound(prefix: string): string | null {
  if (prefix.length === 0) {
    return null;
  }
  const codePoints: number[] = [];
  for (const ch of prefix) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) {
      codePoints.push(cp);
    }
  }
  for (let i = codePoints.length - 1; i >= 0; i--) {
    let cp = codePoints[i]!;
    if (cp >= 0x10ffff) {
      continue;
    }
    cp += 1;
    if (cp >= 0xd800 && cp <= 0xdfff) {
      cp = 0xe000;
    }
    return String.fromCodePoint(...codePoints.slice(0, i), cp);
  }
  return null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function inPlaceholders(count: number, startIdx = 1): string {
  return Array.from({ length: count }, (_, i) => `?${startIdx + i}`).join(",");
}

interface ListCursor {
  k: string;
  gte: boolean;
}

function encodeListCursor(cursor: ListCursor): string {
  return base64UrlEncode(encoder.encode(JSON.stringify(cursor)));
}

function decodeListCursor(token: string): ListCursor | null {
  const bytes = base64UrlDecode(token);
  if (!bytes) {
    return null;
  }
  try {
    const parsed = JSON.parse(decoder.decode(bytes)) as Partial<ListCursor> | null;
    if (parsed && typeof parsed === "object" && typeof parsed.k === "string") {
      return { k: parsed.k, gte: Boolean(parsed.gte) };
    }
    return null;
  } catch {
    return null;
  }
}

export interface ListObjectsPageInput {
  bucket: string;
  prefix: string;
  delimiter: string;
  maxKeys: number;
  startAfter?: string;
  continuationToken?: string;
  marker?: string;
}

export interface ListObjectsPageResult {
  contents: ObjectRow[];
  commonPrefixes: string[];
  isTruncated: boolean;
  nextContinuationToken?: string;
  nextMarker?: string;
}

export class Catalog {
  constructor(private readonly db: D1Database) {}

  async listBuckets(): Promise<BucketRow[]> {
    const res = await this.db
      .prepare("SELECT name, created_at FROM buckets ORDER BY name ASC")
      .all<BucketRow>();
    return res.results;
  }

  async listBucketsWithStats(): Promise<BucketStatsRow[]> {
    const res = await this.db
      .prepare(
        `SELECT b.name, b.created_at,
                COUNT(o.key) AS object_count,
                COALESCE(SUM(o.size), 0) AS total_bytes
         FROM buckets b
         LEFT JOIN objects o ON o.bucket = b.name
         GROUP BY b.name, b.created_at
         ORDER BY b.name ASC`,
      )
      .all<BucketStatsRow>();
    return res.results;
  }

  async getBucket(name: string): Promise<BucketRow | null> {
    return this.db
      .prepare("SELECT name, created_at FROM buckets WHERE name = ?")
      .bind(name)
      .first<BucketRow>();
  }

  async createBucket(name: string, now: number): Promise<"created" | "exists"> {
    const res = await this.db
      .prepare("INSERT OR IGNORE INTO buckets (name, created_at) VALUES (?, ?)")
      .bind(name, now)
      .run();
    return (res.meta.changes ?? 0) > 0 ? "created" : "exists";
  }

  async deleteBucketIfEmpty(
    name: string,
  ): Promise<"deleted" | "not_found" | "not_empty"> {
    const del = await this.db
      .prepare(
        `DELETE FROM buckets
         WHERE name = ?
           AND NOT EXISTS (SELECT 1 FROM objects WHERE bucket = ?)
           AND NOT EXISTS (SELECT 1 FROM multipart_uploads WHERE bucket = ?)`,
      )
      .bind(name, name, name)
      .run();
    if ((del.meta.changes ?? 0) > 0) {
      return "deleted";
    }
    const stillThere = await this.getBucket(name);
    return stillThere ? "not_empty" : "not_found";
  }

  async getObject(bucket: string, key: string): Promise<ObjectRow | null> {
    return this.db
      .prepare(
        `SELECT bucket, key, version_id, size, etag, content_type,
                content_encoding, content_disposition, cache_control,
                user_metadata, is_multipart, part_count, created_at
         FROM objects
         WHERE bucket = ? AND key = ?`,
      )
      .bind(bucket, key)
      .first<ObjectRow>();
  }

  async getObjectPartsWithDrive(versionId: string): Promise<ObjectPartWithDrive[]> {
    const res = await this.db
      .prepare(
        `SELECT op.part_number, op.blob_id, op.byte_offset, op.byte_length,
                b.drive_file_id, b.md5, b.sha256
         FROM object_parts op
         JOIN blobs b ON b.id = op.blob_id
         WHERE op.version_id = ?
         ORDER BY op.part_number ASC`,
      )
      .bind(versionId)
      .all<ObjectPartWithDrive>();
    return res.results;
  }

  async getOverlappingParts(
    versionId: string,
    rangeStart: number,
    rangeEnd: number,
  ): Promise<ObjectPartWithDrive[]> {
    const res = await this.db
      .prepare(
        `SELECT op.part_number, op.blob_id, op.byte_offset, op.byte_length,
                b.drive_file_id, b.md5, b.sha256
         FROM object_parts op
         JOIN blobs b ON b.id = op.blob_id
         WHERE op.version_id = ?
           AND op.byte_offset <= ?
           AND (op.byte_offset + op.byte_length - 1) >= ?
         ORDER BY op.part_number ASC`,
      )
      .bind(versionId, rangeEnd, rangeStart)
      .all<ObjectPartWithDrive>();
    return res.results;
  }

  private markObjectBlobsForGcStmt(
    bucket: string,
    key: string,
    graceUntil: number,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `UPDATE blobs
         SET gc_after = CASE
           WHEN gc_after IS NULL OR gc_after < ?1 THEN ?1
           ELSE gc_after
         END
         WHERE id IN (
           SELECT op.blob_id
           FROM object_parts op
           JOIN objects o ON o.version_id = op.version_id
           WHERE o.bucket = ?2 AND o.key = ?3
         )`,
      )
      .bind(graceUntil, bucket, key);
  }

  private deleteObjectPartsStmt(bucket: string, key: string): D1PreparedStatement {
    return this.db
      .prepare(
        `DELETE FROM object_parts
         WHERE version_id IN (
           SELECT version_id FROM objects WHERE bucket = ?1 AND key = ?2
         )`,
      )
      .bind(bucket, key);
  }

  private upsertObjectStmt(params: {
    bucket: string;
    key: string;
    versionId: string;
    size: number;
    etag: string;
    contentType: string;
    contentEncoding: string | null;
    contentDisposition: string | null;
    cacheControl: string | null;
    userMetadataJson: string;
    isMultipart: number;
    partCount: number;
    now: number;
  }): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO objects (
           bucket, key, version_id, size, etag, content_type,
           content_encoding, content_disposition, cache_control,
           user_metadata, is_multipart, part_count, created_at
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT (bucket, key) DO UPDATE SET
           version_id = excluded.version_id,
           size = excluded.size,
           etag = excluded.etag,
           content_type = excluded.content_type,
           content_encoding = excluded.content_encoding,
           content_disposition = excluded.content_disposition,
           cache_control = excluded.cache_control,
           user_metadata = excluded.user_metadata,
           is_multipart = excluded.is_multipart,
           part_count = excluded.part_count,
           created_at = excluded.created_at`,
      )
      .bind(
        params.bucket,
        params.key,
        params.versionId,
        params.size,
        params.etag,
        params.contentType,
        params.contentEncoding,
        params.contentDisposition,
        params.cacheControl,
        params.userMetadataJson,
        params.isMultipart,
        params.partCount,
        params.now,
      );
  }

  private insertObjectPartsStmts(
    versionId: string,
    parts: ReadonlyArray<{
      partNumber: number;
      blobId: string;
      byteOffset: number;
      byteLength: number;
    }>,
  ): D1PreparedStatement[] {
    const stmts: D1PreparedStatement[] = [];
    for (const partChunk of chunkArray(parts, MAX_INSERT_PART_ROWS)) {
      const valuesSql = partChunk
        .map((_, idx) => {
          const base = idx * 5 + 1;
          return `(?${base}, ?${base + 1}, ?${base + 2}, ?${base + 3}, ?${base + 4})`;
        })
        .join(", ");
      const binds: unknown[] = [];
      for (const p of partChunk) {
        binds.push(versionId, p.partNumber, p.blobId, p.byteOffset, p.byteLength);
      }
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO object_parts (version_id, part_number, blob_id, byte_offset, byte_length)
             VALUES ${valuesSql}`,
          )
          .bind(...binds),
      );
    }
    return stmts;
  }

  async commitSinglePartObject(params: {
    bucket: string;
    key: string;
    versionId: string;
    now: number;
    headers: ObjectHeadersInput;
    blob: {
      id: string;
      driveFileId: string;
      size: number;
      md5: string;
      sha256: string;
    } | null;
  }): Promise<void> {
    const { bucket, key, versionId, now, headers, blob } = params;
    const graceUntil = now + OBJECT_GC_GRACE_MS;

    const stmts: D1PreparedStatement[] = [
      this.markObjectBlobsForGcStmt(bucket, key, graceUntil),
      this.deleteObjectPartsStmt(bucket, key),
    ];

    if (blob) {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO blobs (id, drive_file_id, size, md5, sha256, created_at, gc_after)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)`,
          )
          .bind(blob.id, blob.driveFileId, blob.size, blob.md5, blob.sha256, now),
      );
    }

    stmts.push(
      this.upsertObjectStmt({
        bucket,
        key,
        versionId,
        size: blob ? blob.size : 0,
        etag: blob ? blob.md5 : EMPTY_MD5_HEX,
        contentType: headers.contentType,
        contentEncoding: headers.contentEncoding,
        contentDisposition: headers.contentDisposition,
        cacheControl: headers.cacheControl,
        userMetadataJson: JSON.stringify(headers.userMetadata),
        isMultipart: 0,
        partCount: blob ? 1 : 0,
        now,
      }),
    );

    if (blob) {
      stmts.push(
        ...this.insertObjectPartsStmts(versionId, [
          { partNumber: 1, blobId: blob.id, byteOffset: 0, byteLength: blob.size },
        ]),
      );
    }

    await this.db.batch(stmts);
  }

  async deleteObject(bucket: string, key: string, now: number): Promise<void> {
    const graceUntil = now + OBJECT_GC_GRACE_MS;
    await this.db.batch([
      this.markObjectBlobsForGcStmt(bucket, key, graceUntil),
      this.deleteObjectPartsStmt(bucket, key),
      this.db
        .prepare("DELETE FROM objects WHERE bucket = ?1 AND key = ?2")
        .bind(bucket, key),
    ]);
  }

  async deleteObjectsBatch(
    bucket: string,
    keys: readonly string[],
    now: number,
  ): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    const graceUntil = now + OBJECT_GC_GRACE_MS;
    for (const chunk of chunkArray(keys, MAX_IN_PARAMS)) {
      const gcPlaceholders = inPlaceholders(chunk.length, 3);
      const keyPlaceholders = inPlaceholders(chunk.length, 2);
      await this.db.batch([
        this.db
          .prepare(
            `UPDATE blobs
             SET gc_after = CASE
               WHEN gc_after IS NULL OR gc_after < ?1 THEN ?1
               ELSE gc_after
             END
             WHERE id IN (
               SELECT op.blob_id
               FROM object_parts op
               JOIN objects o ON o.version_id = op.version_id
               WHERE o.bucket = ?2 AND o.key IN (${gcPlaceholders})
             )`,
          )
          .bind(graceUntil, bucket, ...chunk),
        this.db
          .prepare(
            `DELETE FROM object_parts
             WHERE version_id IN (
               SELECT version_id FROM objects WHERE bucket = ?1 AND key IN (${keyPlaceholders})
             )`,
          )
          .bind(bucket, ...chunk),
        this.db
          .prepare(
            `DELETE FROM objects WHERE bucket = ?1 AND key IN (${keyPlaceholders})`,
          )
          .bind(bucket, ...chunk),
      ]);
    }
  }

  async copyObject(params: {
    source: ObjectRow;
    sourceParts: ObjectPartWithDrive[];
    destBucket: string;
    destKey: string;
    newVersionId: string;
    now: number;
    headers: ObjectHeadersInput;
  }): Promise<void> {
    const { source, sourceParts, destBucket, destKey, newVersionId, now, headers } = params;
    const graceUntil = now + OBJECT_GC_GRACE_MS;

    const stmts: D1PreparedStatement[] = [
      this.markObjectBlobsForGcStmt(destBucket, destKey, graceUntil),
      this.deleteObjectPartsStmt(destBucket, destKey),
      this.upsertObjectStmt({
        bucket: destBucket,
        key: destKey,
        versionId: newVersionId,
        size: source.size,
        etag: source.etag,
        contentType: headers.contentType,
        contentEncoding: headers.contentEncoding,
        contentDisposition: headers.contentDisposition,
        cacheControl: headers.cacheControl,
        userMetadataJson: JSON.stringify(headers.userMetadata),
        isMultipart: source.is_multipart,
        partCount: source.part_count,
        now,
      }),
      ...this.insertObjectPartsStmts(
        newVersionId,
        sourceParts.map((p) => ({
          partNumber: p.part_number,
          blobId: p.blob_id,
          byteOffset: p.byte_offset,
          byteLength: p.byte_length,
        })),
      ),
    ];

    // Clear gc_after on blobs now referenced by the destination copy (important for self-copy!).
    const uniqueBlobIds = [...new Set(sourceParts.map((p) => p.blob_id))];
    for (const idChunk of chunkArray(uniqueBlobIds, MAX_IN_PARAMS)) {
      stmts.push(
        this.db
          .prepare(`UPDATE blobs SET gc_after = NULL WHERE id IN (${inPlaceholders(idChunk.length)})`)
          .bind(...idChunk),
      );
    }

    await this.db.batch(stmts);
  }

  async listObjectsPage(input: ListObjectsPageInput): Promise<ListObjectsPageResult> {
    const maxKeys = Math.max(0, Math.min(1000, input.maxKeys));
    if (maxKeys === 0) {
      return { contents: [], commonPrefixes: [], isTruncated: false };
    }

    const prefix = input.prefix;
    const prefixEnd = nextPrefixUpperBound(prefix);
    const delimiter = input.delimiter;

    let cursorKey = prefix;
    let cursorInclusive = true;

    if (input.continuationToken) {
      const decoded = decodeListCursor(input.continuationToken);
      if (decoded && decoded.k >= prefix) {
        cursorKey = decoded.k;
        cursorInclusive = decoded.gte;
      }
    } else if (input.marker && input.marker >= prefix) {
      cursorKey = input.marker;
      cursorInclusive = false;
    } else if (input.startAfter && input.startAfter >= prefix) {
      cursorKey = input.startAfter;
      cursorInclusive = false;
    }

    if (prefixEnd !== null && (cursorKey > prefixEnd || (!cursorInclusive && cursorKey === prefixEnd))) {
      return { contents: [], commonPrefixes: [], isTruncated: false };
    }

    const contents: ObjectRow[] = [];
    const commonPrefixes: string[] = [];
    const seenPrefixes = new Set<string>();
    let totalCount = 0;
    let lastEmittedKeyOrPrefix: { k: string; isPrefix: boolean } | null = null;
    let exhausted = false;

    const truncatedResult = (fallbackKey: string): ListObjectsPageResult => {
      const nextToken = lastEmittedKeyOrPrefix
        ? encodeListCursor(
            lastEmittedKeyOrPrefix.isPrefix
              ? { k: nextPrefixUpperBound(lastEmittedKeyOrPrefix.k) ?? fallbackKey, gte: true }
              : { k: lastEmittedKeyOrPrefix.k, gte: false },
          )
        : undefined;
      return {
        contents,
        commonPrefixes,
        isTruncated: true,
        nextContinuationToken: nextToken,
        nextMarker: lastEmittedKeyOrPrefix?.k,
      };
    };

    const batchSize = Math.min(200, Math.max(32, maxKeys + 1));

    while (!exhausted) {
      if (prefixEnd !== null && (cursorKey > prefixEnd || (cursorKey === prefixEnd && cursorInclusive))) {
        exhausted = true;
        break;
      }

      const lowerOp = cursorInclusive ? ">=" : ">";
      const sql =
        prefixEnd !== null
          ? `SELECT bucket, key, version_id, size, etag, content_type,
                    content_encoding, content_disposition, cache_control,
                    user_metadata, is_multipart, part_count, created_at
             FROM objects
             WHERE bucket = ?1 AND key ${lowerOp} ?2 AND key < ?3
             ORDER BY key ASC
             LIMIT ?4`
          : `SELECT bucket, key, version_id, size, etag, content_type,
                    content_encoding, content_disposition, cache_control,
                    user_metadata, is_multipart, part_count, created_at
             FROM objects
             WHERE bucket = ?1 AND key ${lowerOp} ?2
             ORDER BY key ASC
             LIMIT ?3`;

      const res =
        prefixEnd !== null
          ? await this.db.prepare(sql).bind(input.bucket, cursorKey, prefixEnd, batchSize).all<ObjectRow>()
          : await this.db.prepare(sql).bind(input.bucket, cursorKey, batchSize).all<ObjectRow>();

      const rows = res.results;
      if (rows.length === 0) {
        exhausted = true;
        break;
      }

      let jumpedSubtree = false;

      for (const row of rows) {
        if (delimiter.length > 0) {
          const delimIdx = row.key.indexOf(delimiter, prefix.length);
          if (delimIdx !== -1) {
            const cp = row.key.slice(0, delimIdx + delimiter.length);
            if (!seenPrefixes.has(cp)) {
              if (totalCount >= maxKeys) {
                return truncatedResult(row.key);
              }
              seenPrefixes.add(cp);
              commonPrefixes.push(cp);
              totalCount += 1;
              lastEmittedKeyOrPrefix = { k: cp, isPrefix: true };
            }

            const jumpTo = nextPrefixUpperBound(cp);
            if (jumpTo === null) {
              exhausted = true;
            } else {
              cursorKey = jumpTo;
              cursorInclusive = true;
            }
            jumpedSubtree = true;
            break;
          }
        }

        if (totalCount >= maxKeys) {
          return truncatedResult(row.key);
        }

        contents.push(row);
        totalCount += 1;
        lastEmittedKeyOrPrefix = { k: row.key, isPrefix: false };
        cursorKey = row.key;
        cursorInclusive = false;
      }

      if (!jumpedSubtree && rows.length < batchSize) {
        exhausted = true;
      }
    }

    return {
      contents,
      commonPrefixes,
      isTruncated: false,
    };
  }

  async createMultipartUpload(params: {
    uploadId: string;
    bucket: string;
    key: string;
    headers: ObjectHeadersInput;
    now: number;
  }): Promise<void> {
    const expiresAt = params.now + MULTIPART_EXPIRY_MS;
    await this.db
      .prepare(
        `INSERT INTO multipart_uploads (
           upload_id, bucket, key, content_type, content_encoding,
           content_disposition, cache_control, user_metadata,
           state, completing_at, created_at, expires_at
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'open', NULL, ?9, ?10)`,
      )
      .bind(
        params.uploadId,
        params.bucket,
        params.key,
        params.headers.contentType,
        params.headers.contentEncoding,
        params.headers.contentDisposition,
        params.headers.cacheControl,
        JSON.stringify(params.headers.userMetadata),
        params.now,
        expiresAt,
      )
      .run();
  }

  async getMultipartUpload(
    bucket: string,
    key: string,
    uploadId: string,
  ): Promise<MultipartUploadRow | null> {
    return this.db
      .prepare(
        `SELECT upload_id, bucket, key, content_type, content_encoding,
                content_disposition, cache_control, user_metadata,
                state, completing_at, created_at, expires_at
         FROM multipart_uploads
         WHERE upload_id = ?1 AND bucket = ?2 AND key = ?3`,
      )
      .bind(uploadId, bucket, key)
      .first<MultipartUploadRow>();
  }

  async commitMultipartPart(params: {
    uploadId: string;
    partNumber: number;
    blob: {
      id: string;
      driveFileId: string;
      size: number;
      md5: string;
      sha256: string;
    };
    now: number;
  }): Promise<void> {
    const { uploadId, partNumber, blob, now } = params;
    const graceUntil = now + MULTIPART_GC_GRACE_MS;

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE blobs
           SET gc_after = CASE
             WHEN gc_after IS NULL OR gc_after < ?1 THEN ?1
             ELSE gc_after
           END
           WHERE id IN (
             SELECT blob_id FROM multipart_parts
             WHERE upload_id = ?2 AND part_number = ?3
           )`,
        )
        .bind(graceUntil, uploadId, partNumber),
      this.db
        .prepare(
          `INSERT INTO blobs (id, drive_file_id, size, md5, sha256, created_at, gc_after)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)`,
        )
        .bind(blob.id, blob.driveFileId, blob.size, blob.md5, blob.sha256, now),
      this.db
        .prepare(
          `INSERT INTO multipart_parts (upload_id, part_number, blob_id, size, etag, uploaded_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT (upload_id, part_number) DO UPDATE SET
             blob_id = excluded.blob_id,
             size = excluded.size,
             etag = excluded.etag,
             uploaded_at = excluded.uploaded_at`,
        )
        .bind(uploadId, partNumber, blob.id, blob.size, blob.md5, now),
    ]);
  }

  async listMultipartParts(uploadId: string): Promise<MultipartPartRow[]> {
    const res = await this.db
      .prepare(
        `SELECT upload_id, part_number, blob_id, size, etag, uploaded_at
         FROM multipart_parts
         WHERE upload_id = ?1
         ORDER BY part_number ASC`,
      )
      .bind(uploadId)
      .all<MultipartPartRow>();
    return res.results;
  }

  async listMultipartUploads(params: {
    bucket: string;
    prefix?: string;
    keyMarker?: string;
    uploadIdMarker?: string;
    maxUploads?: number;
  }): Promise<{ uploads: MultipartUploadRow[]; isTruncated: boolean }> {
    const limit = Math.max(1, Math.min(1000, params.maxUploads ?? 1000));
    const prefix = params.prefix ?? "";
    const prefixEnd = nextPrefixUpperBound(prefix);

    let sql = `SELECT upload_id, bucket, key, content_type, content_encoding,
                      content_disposition, cache_control, user_metadata,
                      state, completing_at, created_at, expires_at
               FROM multipart_uploads
               WHERE bucket = ?1 AND state = 'open'`;
    const binds: unknown[] = [params.bucket];
    let idx = 2;

    if (prefix.length > 0) {
      sql += ` AND key >= ?${idx}`;
      binds.push(prefix);
      idx += 1;
      if (prefixEnd !== null) {
        sql += ` AND key < ?${idx}`;
        binds.push(prefixEnd);
        idx += 1;
      }
    }

    if (params.keyMarker) {
      if (params.uploadIdMarker) {
        sql += ` AND (key > ?${idx} OR (key = ?${idx} AND upload_id > ?${idx + 1}))`;
        binds.push(params.keyMarker, params.uploadIdMarker);
        idx += 2;
      } else {
        sql += ` AND key > ?${idx}`;
        binds.push(params.keyMarker);
        idx += 1;
      }
    }

    sql += ` ORDER BY key ASC, upload_id ASC LIMIT ?${idx}`;
    binds.push(limit + 1);

    const res = await this.db.prepare(sql).bind(...binds).all<MultipartUploadRow>();
    const isTruncated = res.results.length > limit;
    return {
      uploads: isTruncated ? res.results.slice(0, limit) : res.results,
      isTruncated,
    };
  }

  async acquireMultipartCompleteLock(
    bucket: string,
    key: string,
    uploadId: string,
    now: number,
  ): Promise<
    | { status: "acquired"; upload: MultipartUploadRow }
    | { status: "missing" }
    | { status: "busy" }
  > {
    const staleThreshold = now - 60_000;
    const updated = await this.db
      .prepare(
        `UPDATE multipart_uploads
         SET state = 'completing', completing_at = ?1
         WHERE upload_id = ?2
           AND bucket = ?3
           AND key = ?4
           AND (state = 'open' OR (state = 'completing' AND completing_at < ?5))
         RETURNING upload_id, bucket, key, content_type, content_encoding,
                   content_disposition, cache_control, user_metadata,
                   state, completing_at, created_at, expires_at`,
      )
      .bind(now, uploadId, bucket, key, staleThreshold)
      .first<MultipartUploadRow>();

    if (updated) {
      return { status: "acquired", upload: updated };
    }
    const existing = await this.getMultipartUpload(bucket, key, uploadId);
    if (!existing || existing.state === "aborted") {
      return { status: "missing" };
    }
    return { status: "busy" };
  }

  async releaseMultipartCompleteLock(uploadId: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE multipart_uploads
         SET state = 'open', completing_at = NULL
         WHERE upload_id = ?1 AND state = 'completing'`,
      )
      .bind(uploadId)
      .run();
  }

  async commitCompleteMultipartUpload(params: {
    upload: MultipartUploadRow;
    newVersionId: string;
    totalSize: number;
    multipartEtag: string;
    selectedParts: Array<{
      partNumber: number;
      blobId: string;
      byteOffset: number;
      byteLength: number;
    }>;
    unselectedBlobIds: string[];
    now: number;
  }): Promise<void> {
    const {
      upload,
      newVersionId,
      totalSize,
      multipartEtag,
      selectedParts,
      unselectedBlobIds,
      now,
    } = params;

    const objectGrace = now + OBJECT_GC_GRACE_MS;
    const partGrace = now + MULTIPART_GC_GRACE_MS;

    const stmts: D1PreparedStatement[] = [
      this.markObjectBlobsForGcStmt(upload.bucket, upload.key, objectGrace),
      this.deleteObjectPartsStmt(upload.bucket, upload.key),
      this.upsertObjectStmt({
        bucket: upload.bucket,
        key: upload.key,
        versionId: newVersionId,
        size: totalSize,
        etag: multipartEtag,
        contentType: upload.content_type,
        contentEncoding: upload.content_encoding,
        contentDisposition: upload.content_disposition,
        cacheControl: upload.cache_control,
        userMetadataJson: upload.user_metadata,
        isMultipart: 1,
        partCount: selectedParts.length,
        now,
      }),
      ...this.insertObjectPartsStmts(newVersionId, selectedParts),
    ];

    for (const idChunk of chunkArray(unselectedBlobIds, MAX_IN_PARAMS)) {
      stmts.push(
        this.db
          .prepare(
            `UPDATE blobs
             SET gc_after = CASE
               WHEN gc_after IS NULL OR gc_after < ?1 THEN ?1
               ELSE gc_after
             END
             WHERE id IN (${inPlaceholders(idChunk.length, 2)})`,
          )
          .bind(partGrace, ...idChunk),
      );
    }

    stmts.push(
      this.db
        .prepare("DELETE FROM multipart_uploads WHERE upload_id = ?1")
        .bind(upload.upload_id),
    );

    await this.db.batch(stmts);
  }

  async abortMultipartUpload(uploadId: string, now: number): Promise<void> {
    const graceUntil = now + MULTIPART_GC_GRACE_MS;
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE blobs
           SET gc_after = CASE
             WHEN gc_after IS NULL OR gc_after < ?1 THEN ?1
             ELSE gc_after
           END
           WHERE id IN (
             SELECT blob_id FROM multipart_parts WHERE upload_id = ?2
           )`,
        )
        .bind(graceUntil, uploadId),
      this.db
        .prepare("DELETE FROM multipart_uploads WHERE upload_id = ?1")
        .bind(uploadId),
    ]);
  }

  async recordOrphanBlobForGc(params: {
    id: string;
    driveFileId: string;
    size: number;
    md5: string;
    sha256: string;
    now: number;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO blobs (id, drive_file_id, size, md5, sha256, created_at, gc_after)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)`,
      )
      .bind(
        params.id,
        params.driveFileId,
        params.size,
        params.md5,
        params.sha256,
        params.now,
      )
      .run();
  }

  async expireStaleMultipartUploads(now: number, limit = 50): Promise<number> {
    const res = await this.db
      .prepare(
        `SELECT upload_id FROM multipart_uploads
         WHERE expires_at <= ?1
         ORDER BY expires_at ASC
         LIMIT ?2`,
      )
      .bind(now, limit)
      .all<{ upload_id: string }>();

    if (res.results.length === 0) {
      return 0;
    }

    const ids = res.results.map((r) => r.upload_id);
    for (const idChunk of chunkArray(ids, MAX_IN_PARAMS)) {
      await this.db.batch([
        this.db
          .prepare(
            `UPDATE blobs
             SET gc_after = CASE
               WHEN gc_after IS NULL OR gc_after < ?1 THEN ?1
               ELSE gc_after
             END
             WHERE id IN (
               SELECT blob_id FROM multipart_parts
               WHERE upload_id IN (${inPlaceholders(idChunk.length, 2)})
             )`,
          )
          .bind(now, ...idChunk),
        this.db
          .prepare(`DELETE FROM multipart_uploads WHERE upload_id IN (${inPlaceholders(idChunk.length)})`)
          .bind(...idChunk),
      ]);
    }

    return ids.length;
  }

  async clearGcOnReferencedBlobs(): Promise<void> {
    await this.db
      .prepare(
        `UPDATE blobs
         SET gc_after = NULL
         WHERE gc_after IS NOT NULL
           AND (
             EXISTS (SELECT 1 FROM object_parts op WHERE op.blob_id = blobs.id)
             OR EXISTS (SELECT 1 FROM multipart_parts mp WHERE mp.blob_id = blobs.id)
           )`,
      )
      .run();
  }

  async getPendingGcBlobs(now: number, limit = 25): Promise<BlobRow[]> {
    const res = await this.db
      .prepare(
        `SELECT id, drive_file_id, size, md5, sha256, created_at, gc_after
         FROM blobs
         WHERE gc_after IS NOT NULL
           AND gc_after <= ?1
           AND NOT EXISTS (SELECT 1 FROM object_parts op WHERE op.blob_id = blobs.id)
           AND NOT EXISTS (SELECT 1 FROM multipart_parts mp WHERE mp.blob_id = blobs.id)
         ORDER BY gc_after ASC
         LIMIT ?2`,
      )
      .bind(now, limit)
      .all<BlobRow>();
    return res.results;
  }

  async deleteBlobIfUnreferenced(blobId: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        `DELETE FROM blobs
         WHERE id = ?1
           AND gc_after IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM object_parts op WHERE op.blob_id = blobs.id)
           AND NOT EXISTS (SELECT 1 FROM multipart_parts mp WHERE mp.blob_id = blobs.id)`,
      )
      .bind(blobId)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async findMissingDriveFileIds(driveFileIds: readonly string[]): Promise<Set<string>> {
    const existing = new Set<string>();
    for (const chunk of chunkArray(driveFileIds, MAX_IN_PARAMS)) {
      const res = await this.db
        .prepare(`SELECT drive_file_id FROM blobs WHERE drive_file_id IN (${inPlaceholders(chunk.length)})`)
        .bind(...chunk)
        .all<{ drive_file_id: string }>();
      for (const row of res.results) {
        existing.add(row.drive_file_id);
      }
    }
    const missing = new Set<string>();
    for (const id of driveFileIds) {
      if (!existing.has(id)) {
        missing.add(id);
      }
    }
    return missing;
  }

  async sampleActiveBlobs(limit = 15): Promise<BlobRow[]> {
    const res = await this.db
      .prepare(
        `SELECT id, drive_file_id, size, md5, sha256, created_at, gc_after
         FROM blobs
         WHERE id IN (SELECT DISTINCT blob_id FROM object_parts)
         ORDER BY RANDOM()
         LIMIT ?1`,
      )
      .bind(limit)
      .all<BlobRow>();
    return res.results;
  }

  async getSystemMeta(key: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT value FROM system_meta WHERE key = ?1")
      .bind(key)
      .first<{ value: string }>();
    return row ? row.value : null;
  }

  async setSystemMeta(key: string, value: string, now: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO system_meta (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT (key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .bind(key, value, now)
      .run();
  }

  async getAllSystemMeta(): Promise<Record<string, { value: string; updatedAt: number }>> {
    const res = await this.db
      .prepare("SELECT key, value, updated_at FROM system_meta")
      .all<{ key: string; value: string; updated_at: number }>();
    const map: Record<string, { value: string; updatedAt: number }> = {};
    for (const row of res.results) {
      map[row.key] = { value: row.value, updatedAt: row.updated_at };
    }
    return map;
  }

  async getSystemStats(): Promise<{
    totalObjects: number;
    totalBytes: number;
    pendingGcBlobs: number;
    openMultiparts: number;
  }> {
    const [objRow, gcRow, mpRow] = await this.db.batch([
      this.db.prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS bytes FROM objects"),
      this.db.prepare("SELECT COUNT(*) AS cnt FROM blobs WHERE gc_after IS NOT NULL"),
      this.db.prepare("SELECT COUNT(*) AS cnt FROM multipart_uploads WHERE state = 'open'"),
    ]);

    const objStats = objRow?.results[0] as { cnt: number; bytes: number } | undefined;
    const gcStats = gcRow?.results[0] as { cnt: number } | undefined;
    const mpStats = mpRow?.results[0] as { cnt: number } | undefined;

    return {
      totalObjects: Number(objStats?.cnt ?? 0),
      totalBytes: Number(objStats?.bytes ?? 0),
      pendingGcBlobs: Number(gcStats?.cnt ?? 0),
      openMultiparts: Number(mpStats?.cnt ?? 0),
    };
  }
}
