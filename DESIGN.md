# gds3 architecture, design, and implementation plan

`gds3` is a self-hosted, S3-compatible object storage gateway that runs on the Cloudflare Free plan and stores object data invisibly in Google Drive.

Target workloads:
- Photos (10 MB to 20 MB per object, single-request uploads and gallery previews)
- Audiobooks (200 MB to 2 GB per object, multipart uploads and instant byte-range seeking)
- General personal object storage accessed from standard S3 clients (`aws` CLI, `rclone`, S3 SDKs) and a minimal black-and-white Web UI

---

## 1. Design goals and honest limits

Google Drive acts as invisible raw blob storage. Files in Google Drive do not mirror S3 bucket or folder names. Instead, Cloudflare D1 (SQLite) owns the object namespace, versions, chunk maps, and checksums.

| S3 property | Target guarantee | How `gds3` achieves it | Hard ceiling to know upfront |
| :--- | :--- | :--- | :--- |
| **Integrity** | Near-S3 | Google Drive calculates `sha256Checksum`, `md5Checksum`, and exact `size` server-side for every uploaded binary blob. The Worker verifies those values against client checksums before committing metadata to D1. | Checksums verify bytes stored by Google Drive on upload and during periodic scrubbing, not continuous hardware scrubbing inside Google's datacenters. |
| **Consistency** | Strong (matches S3) | Blobs in Drive are immutable. Every write uploads a new Drive file first, then commits the key swap in one atomic D1 `batch()` transaction. Reads and listings immediately see the new version and never see half-written data. | Strong consistency relies on D1's primary database without stale read replicas. |
| **Reliability and durability** | High for personal use | D1 Time Travel (7 days on Free) protects metadata. A daily Cron job exports a compressed full catalog snapshot to Google Drive (`_catalog/`), so your files remain recoverable even if your Cloudflare account is lost. | A single personal Google account is one provider under consumer terms. Do not keep the only copy of irreplaceable data in one Google account. |
| **Availability** | Good for personal and light app use | Cloudflare edge handles routing and metadata. Blobs stream directly from Google Drive with `Range` support. | Google Drive throttles bursts (~10 requests/sec per user) and caps uploads at 750 GB per rolling 24 hours. Heavy parallel backup tools will receive `503 SlowDown`. |

---

## 2. System architecture

```mermaid
flowchart TD
    Client["S3 clients (aws CLI, rclone, SDKs)"] -->|"HTTPS + AWS SigV4 or Presigned URL"| Worker
    Browser["Browser (Minimal B/W Web UI)"] -->|"HTTPS + Session Cookie (/_ui)"| Worker

    subgraph Cloudflare["Cloudflare Free Plan"]
        Worker["Cloudflare Worker (gds3)"]
        D1["Cloudflare D1 (SQLite metadata catalog)"]
        CronGC["Cron (every 15m): GC + multipart expiry"]
        CronBackup["Cron (daily): Catalog backup + scrubber"]
        Worker --> D1
        CronGC --> Worker
        CronBackup --> Worker
    end

    Worker -->|"Upload / Range GET / Delete (ReadableStream)"| Drive["Google Drive API v3 (flat blob folder + _catalog/)"]
```

### Component responsibilities

1. **Cloudflare Worker (`src/index.ts`)**
   - Routes standard S3 requests (`/:bucket`, `/:bucket/:key`, `/`) and Web UI requests (`/_ui`, `/_ui/api/*`).
   - Verifies AWS Signature v4 headers and presigned query URLs using Web Crypto (`HMAC-SHA256`).
   - Streams upload and download payloads through `ReadableStream` without buffering whole files in RAM.
   - Translates S3 XML requests and responses to and from D1 and Google Drive API v3.

2. **Cloudflare D1 (SQLite)**
   - Single source of truth for buckets, object keys, versions, ordered chunk lists, byte offsets, checksums, in-progress multipart uploads, and deferred garbage collection.
   - Executes state transitions atomically via `env.DB.batch([...])`.

3. **Google Drive (invisible blob store)**
   - Holds one dedicated root folder configured by `GDRIVE_ROOT_FOLDER_ID` containing:
     - `blobs/` (or flat root folder) storing immutable binary files named `blob_<uuid>`.
     - `_catalog/` storing daily gzipped metadata backups (`catalog-YYYY-MM-DD.json.gz`).
   - Never mutates an existing blob file in place.

4. **Cloudflare Cron Triggers (2 of 5 Free-plan triggers)**
   - `*/15 * * * *`: Deletes up to 25 expired unreferenced blobs per run and marks stale multipart uploads (> 24 hours old) for cleanup.
   - `0 3 * * *`: Exports the D1 catalog snapshot to Google Drive `_catalog/` (retaining the last 14 daily snapshots) and spot-checks up to 15 random blobs in Drive for existence and checksum match.

---

## 3. Data model (Cloudflare D1)

All timestamps are Unix epoch milliseconds (`INTEGER`). All binary hashes are lowercase hex strings.

```sql
CREATE TABLE buckets (
    name TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
);

CREATE TABLE blobs (
    id TEXT PRIMARY KEY,
    drive_file_id TEXT NOT NULL UNIQUE,
    size INTEGER NOT NULL,
    md5 TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    gc_after INTEGER
);

CREATE INDEX idx_blobs_gc
    ON blobs (gc_after)
    WHERE gc_after IS NOT NULL;

CREATE TABLE objects (
    bucket TEXT NOT NULL REFERENCES buckets(name),
    key TEXT NOT NULL,
    version_id TEXT NOT NULL UNIQUE,
    size INTEGER NOT NULL,
    etag TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    content_encoding TEXT,
    content_disposition TEXT,
    cache_control TEXT,
    user_metadata TEXT NOT NULL DEFAULT '{}',
    is_multipart INTEGER NOT NULL DEFAULT 0,
    part_count INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (bucket, key)
);

CREATE TABLE object_parts (
    version_id TEXT NOT NULL,
    part_number INTEGER NOT NULL,
    blob_id TEXT NOT NULL REFERENCES blobs(id),
    byte_offset INTEGER NOT NULL,
    byte_length INTEGER NOT NULL,
    PRIMARY KEY (version_id, part_number)
);

CREATE INDEX idx_object_parts_blob
    ON object_parts (blob_id);

CREATE INDEX idx_object_parts_offset
    ON object_parts (version_id, byte_offset);

CREATE TABLE multipart_uploads (
    upload_id TEXT PRIMARY KEY,
    bucket TEXT NOT NULL REFERENCES buckets(name),
    key TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    content_encoding TEXT,
    content_disposition TEXT,
    cache_control TEXT,
    user_metadata TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'open'
        CHECK (state IN ('open', 'completing', 'aborted')),
    completing_at INTEGER,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE INDEX idx_multipart_bucket_key
    ON multipart_uploads (bucket, key);

CREATE INDEX idx_multipart_expires
    ON multipart_uploads (expires_at);

CREATE TABLE multipart_parts (
    upload_id TEXT NOT NULL REFERENCES multipart_uploads(upload_id) ON DELETE CASCADE,
    part_number INTEGER NOT NULL,
    blob_id TEXT NOT NULL REFERENCES blobs(id),
    size INTEGER NOT NULL,
    etag TEXT NOT NULL,
    uploaded_at INTEGER NOT NULL,
    PRIMARY KEY (upload_id, part_number)
);

CREATE INDEX idx_multipart_parts_blob
    ON multipart_parts (blob_id);

CREATE TABLE system_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
```

### Why this schema works cleanly under D1 Free limits

- **Indexed prefix listing:** `PRIMARY KEY (bucket, key)` orders keys lexicographically in UTF-8 byte order, matching S3. `ListObjectsV2` queries use `WHERE bucket = ? AND key >= ? AND key < ? ORDER BY key LIMIT ?` instead of `LIKE`, keeping row reads proportional to page size instead of scanning the full table. When `delimiter` is set, discovering a common prefix jumps the cursor directly past its subtree via `nextPrefixUpperBound(cp)` so deep virtual folders never trigger full scans.
- **No refcount drift:** `CopyObject` reuses existing `blob_id` entries without copying bytes in Google Drive. Garbage collection never relies on manual reference counters. Instead, it only deletes a blob when `gc_after <= now` AND `NOT EXISTS` in `object_parts` AND `NOT EXISTS` in `multipart_parts`.
- **No broken in-flight downloads:** Overwriting or deleting an object sets `gc_after = MAX(COALESCE(gc_after, 0), now + 600_000)` (a 10-minute grace period that is only ever extended, never shortened). Any reader currently streaming the old version finishes cleanly before Cron removes the Drive file.
- **D1 bound-parameter limits:** Multi-row `object_parts` inserts are chunked to at most 16 rows (80 parameters) per statement and `IN (...)` lookups are chunked to 80 parameters, staying safely under D1's 100-parameter per-statement limit.

---

## 4. Core data flows and invariants

### 4.1 Authentication (AWS Signature v4 and presigned URLs)

- Supports path-style URLs (`https://s3.example.com/<bucket>/<key>`) for v1. Virtual-hosted-style buckets can be added later via a wildcard DNS zone if needed.
- Supports both `Authorization: AWS4-HMAC-SHA256 ...` headers and query-string presigned URLs (`X-Amz-Algorithm=AWS4-HMAC-SHA256`).
- Verifies signatures with constant-time comparison via Web Crypto (`crypto.subtle.timingSafeEqual` or byte-wise XOR fallback).
- Rejects clock skew outside 15 minutes (`RequestTimeTooSkewed`), matching S3.
- Supports multiple access keys via a JSON secret (`S3_ACCESS_KEYS`) so you can rotate keys or give separate credentials to `rclone`, apps, and personal devices.

#### Payload hash modes (Free-plan CPU friendly)

Because the Free plan allows 10 ms CPU time per request, the Worker avoids hashing large upload bodies in JavaScript:

1. `x-amz-content-sha256: UNSIGNED-PAYLOAD`: Streams `request.body` straight to Google Drive. If `Content-MD5` or `x-amz-checksum-sha256` is present, compares it against Google Drive's returned checksum.
2. `x-amz-content-sha256: <64-hex-sha256>`: Verifies the SigV4 signature using that hex string, streams `request.body` straight to Google Drive, then verifies `drive.sha256Checksum === headerHash`. If they do not match, deletes the Drive file immediately and returns `400 XAmzContentSHA256Mismatch`.
3. `STREAMING-AWS4-HMAC-SHA256-PAYLOAD`, `STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER`, or `STREAMING-UNSIGNED-PAYLOAD-TRAILER` (`aws-chunked` used by newer AWS CLI and SDK versions): Strips chunk framing and trailers through a lightweight `TransformStream` before streaming bytes to Google Drive, reads expected byte length from `x-amz-decoded-content-length`, strips `aws-chunked` from stored `Content-Encoding`, and verifies any trailing checksum against Google Drive's returned checksum.

### 4.2 Single-part upload (`PutObject`, photos 10 MB to 20 MB)

1. Verify SigV4 and check that `bucket` exists in D1.
2. **Zero-byte fast path:** If the payload is 0 bytes (`Content-Length: 0` or `x-amz-decoded-content-length: 0`), commit directly to D1 with `size = 0`, `etag = 'd41d8cd98f00b204e9800998ecf8427e'`, `part_count = 0`, and zero `object_parts` rows (saving 2 Drive subrequests). `GetObject` on a 0-byte object returns `200 OK` (or `416 InvalidRange` when `Range` is requested) without touching Drive.
3. Otherwise, generate `blob_id = crypto.randomUUID()`.
4. Upload `request.body` to Google Drive via a two-step resumable streaming upload (`supportsAllDrives=true`, 2 subrequests, zero full-file buffering):
   - **Step 1 (initiate session):** `POST https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size,md5Checksum,sha256Checksum` with `X-Upload-Content-Type: application/octet-stream` and JSON metadata `{ name: "blob_<blob_id>", parents: [GDRIVE_ROOT_FOLDER_ID], appProperties: { gds3_blob: blob_id } }`. Read the session URL from the `Location` response header.
   - **Step 2 (stream bytes):** `PUT` directly to the `Location` URL with `body: request.body` and `duplex: "half"`. Google Drive streams the bytes to storage and returns `{ id, size, md5Checksum, sha256Checksum }` in the JSON response.
4. Validate Drive's response:
   - `Number(resp.size)` matches `Content-Length` (when provided).
   - `resp.sha256Checksum` matches signed/checksum SHA-256 (when provided).
   - `resp.md5Checksum` matches `Content-MD5` (when provided).
   - On any mismatch, delete the Drive file (falling back to inserting a `gc_after = 0` row if Drive delete fails) and return `400 BadDigest` or `400 XAmzContentSHA256Mismatch`.
5. Commit atomically in one `env.DB.batch([...])`:
   - Insert row into `blobs`.
   - Mark any previous version's blobs for `(bucket, key)` with `gc_after = now + 600_000`.
   - Delete previous `object_parts` for `(bucket, key)`.
   - Upsert `objects` with `version_id = crypto.randomUUID()`, `etag = md5Checksum`, `is_multipart = 0`, `part_count = 1`.
   - Insert one row into `object_parts` (`part_number = 1, byte_offset = 0, byte_length = size`).
6. Return `200 OK` with `ETag: "<md5Checksum>"`.

### 4.3 Multipart upload (audiobooks 200 MB to 2 GB)

1. **`CreateMultipartUpload`**: Validate bucket, insert an `'open'` row in `multipart_uploads` (`expires_at = now + 24h`), return XML `<UploadId>`.
2. **`UploadPart`**:
   - Validate `upload_id` is `'open'` and `partNumber` is `1..10000`.
   - Stream the part body to Google Drive as an immutable blob (`blob_<uuid>`) using the same two-step resumable upload with `duplex: "half"` and verify `size`, `sha256Checksum`, and `md5Checksum`.
   - Atomically in `db.batch()`: insert into `blobs`, mark any previously uploaded blob for `(upload_id, part_number)` with `gc_after = now + 60_000`, upsert `multipart_parts`.
   - Return `200 OK` with `ETag: "<md5Checksum>"`.
3. **`CompleteMultipartUpload`**:
   - Parse XML `<CompleteMultipartUpload>` part list. Verify parts are in strictly ascending `PartNumber` order, every `(PartNumber, ETag)` matches `multipart_parts`, and every non-final part is `>= 5 MiB` (per S3 specification).
   - Guard against concurrent completion races with a single conditional statement (avoiding D1's zero-row batch caveat):
     ```sql
     UPDATE multipart_uploads
     SET state = 'completing', completing_at = ?
     WHERE upload_id = ? AND (state = 'open' OR (state = 'completing' AND completing_at < ?))
     RETURNING upload_id;
     ```
     If 0 rows return, return `404 NoSuchUpload` (or `409` if actively completing).
   - Compute cumulative `byte_offset` for each part and compute the standard S3 multipart ETag: `hex(md5(concat(raw_16byte_part_md5s))) + "-" + partCount`.
   - Execute one atomic `db.batch()`:
     - Mark any replaced object version's blobs with `gc_after = now + 600_000` and delete its `object_parts`.
     - Mark any unreferenced parts of this `upload_id` with `gc_after = now + 60_000`.
     - Upsert `objects` with `new_version_id`, total `size`, multipart `etag`, `is_multipart = 1`, `part_count`.
     - Insert all `object_parts` rows (grouped into multi-row `INSERT` statements to stay well below D1 statement and parameter limits).
     - Delete the `multipart_uploads` row (cascading `multipart_parts`).
   - Return XML `<CompleteMultipartUploadResult>`.
4. **`AbortMultipartUpload`**:
   - Atomically mark all `multipart_parts` blobs for `upload_id` with `gc_after = now + 60_000` and delete the `multipart_uploads` row.

### 4.4 Download and byte-range seeking (`GetObject` and `HeadObject`)

1. Look up `(bucket, key)` in `objects` (404 `NoSuchKey` if missing).
2. For `HeadObject`, return headers (`Content-Length`, `Content-Type`, `ETag`, `Last-Modified`, `Accept-Ranges: bytes`, `x-amz-meta-*`) immediately from D1 without touching Google Drive.
3. For `GetObject`:
   - Parse optional `Range` header (supporting `bytes=start-end`, `bytes=start-`, and suffix `bytes=-suffix`; return `416 InvalidRange` if unsatisfiable).
   - Query only the overlapping chunks from `object_parts JOIN blobs`:
     ```sql
     SELECT op.part_number, op.byte_offset, op.byte_length, b.drive_file_id
     FROM object_parts op
     JOIN blobs b ON b.id = op.blob_id
     WHERE op.version_id = ?
       AND op.byte_offset <= ?
       AND (op.byte_offset + op.byte_length - 1) >= ?
     ORDER BY op.part_number ASC
     ```
   - Guard Free-plan subrequest ceiling upfront: if the overlapping chunk count exceeds `MAX_CHUNKS_PER_GET` (default `45`), return `503 SlowDown` with an explicit message recommending a ranged `GET` (clients like `rclone`, `aws s3 cp`, and audio players already issue ranged `GET`s) or uploading with 64 MB parts.
   - Return a streaming `Response` (`200 OK` or `206 Partial Content` with `Content-Range`) backed by a `ReadableStream` that fetches each overlapping chunk sequentially from Google Drive using exact sub-chunk `Range` headers (`bytes=<localStart>-<localEnd>`), cancelling upstream streams immediately if the client disconnects.

### 4.5 Instant zero-copy `CopyObject`

- Reads source `objects` and `object_parts` from D1, generates a `new_version_id`, and inserts matching `object_parts` pointing to the same `blob_id` rows inside one atomic `db.batch()`.
- Transfers zero bytes through Cloudflare or Google Drive, finishes in milliseconds, and shares immutable blobs safely because GC verifies `NOT EXISTS` before deleting any Drive file.

### 4.6 Garbage collection, orphan sweep, and disaster recovery

1. **Deferred GC (`*/15 * * * *` Cron):**
   - Queries expired `multipart_uploads` (`expires_at <= now`), marks their part blobs `gc_after = now`, and deletes the expired upload rows.
   - Clears `gc_after = NULL` on any `blobs` row that is still referenced by `object_parts` or `multipart_parts`.
   - Selects up to 25 unreferenced blobs where `gc_after <= now`, deletes each from Google Drive (treating Drive `404` as success so retries are idempotent), and deletes the `blobs` row from D1 only after Drive confirms deletion.
2. **Untracked Drive orphan sweep (part of daily Cron):**
   - Lists Drive files inside `GDRIVE_ROOT_FOLDER_ID` created more than 24 hours ago with `appProperties has { key='gds3_blob' }`.
   - Deletes up to 15 files whose `drive_file_id` is absent from D1 `blobs` per run (catches blobs left behind if a Worker crashed mid-upload before committing to D1 while staying well within Free-plan subrequest limits).
3. **Daily catalog backup (`0 3 * * *` Cron):**
   - Exports `buckets`, `objects`, `object_parts`, and `blobs` as NDJSON, compresses via native `CompressionStream('gzip')`, and uploads to `_catalog/catalog-YYYY-MM-DD.ndjson.gz` in Google Drive.
   - Prunes snapshots older than 14 days and updates `system_meta.last_backup_at`.
   - **Recovery guarantee:** Even if D1 and the entire Cloudflare account are destroyed, downloading `catalog-YYYY-MM-DD.ndjson.gz` from Google Drive gives every bucket, key, metadata field, chunk order, Drive file ID, and SHA-256 checksum needed to restore D1 or reconstruct every file locally with a small recovery script.
4. **Daily light integrity scrub (`0 3 * * *` Cron):**
   - Samples up to 15 random active `blobs` rows, fetches Drive metadata (`fields=id,size,sha256Checksum,trashed`), and records any mismatch or missing file in `system_meta.last_scrub_status` (surfaced as a warning banner in the Web UI).

---

## 5. Cloudflare Free plan budget

| Resource | Cloudflare Free limit | `gds3` design budget | Notes |
| :--- | :--- | :--- | :--- |
| Request upload body | 100 MB | Single PUT <= 95 MB; multipart parts recommended **64 MB** | Cloudflare edge returns `413` above 100 MB. |
| Download response body | Unlimited | Streaming via `ReadableStream` | 2 GB audiobooks stream cleanly. |
| Worker memory | 128 MB | < 10 MB typical | Never call `.arrayBuffer()` on object bodies. |
| CPU time per request / Cron | 10 ms | ~1 to 3 ms | Drive computes SHA-256/MD5; SigV4 runs on tiny strings; `ReadableStream` I/O does not count toward CPU. |
| External `fetch()` subrequests | 50 per invocation | Put/UploadPart: 2; Range GET: 1 to 2; Full 2 GB GET at 64 MB parts: 32; Cron GC batch: <= 25 | At 64 MB chunks, full single-stream `GET` supports up to ~2.8 GB (45 chunks) on Free. Ranged clients (`aws s3 cp`, `rclone`, audio players) have no practical file-size ceiling. |
| D1 storage | 500 MB per DB | ~500 bytes per object | Holds 500,000+ objects easily. |
| D1 reads / writes | 5M reads/day, 100k writes/day | Indexed point lookups and key-range scans | `PRIMARY KEY (bucket, key)` prevents full table scans. |
| Cron triggers | 5 per account | 2 triggers (`*/15 * * * *` and `0 3 * * *`) | Leaves 3 triggers free for other projects. |

### Recommended client settings on the Free plan

- **`aws` CLI:** `aws configure set default.s3.multipart_chunksize 64MB` and `aws configure set default.s3.multipart_threshold 64MB`
- **`rclone`:** `--s3-chunk-size 64M --s3-upload-cutoff 64M`
- **Google Cloud OAuth app:** Publish the OAuth consent screen to **Production** (or use a Workspace Internal app / Service Account on a Shared Drive). Leaving a personal Google Cloud OAuth app in **Testing** mode causes Google to expire the refresh token every 7 days.

---

## 6. S3 API surface (v1 scope)

### Included in v1

| Group | Operations |
| :--- | :--- |
| **Service & Buckets** | `ListBuckets` (`GET /`), `CreateBucket` (`PUT /:bucket`), `HeadBucket` (`HEAD /:bucket`), `DeleteBucket` (`DELETE /:bucket` when empty) |
| **Objects** | `PutObject`, `GetObject` (full + `Range` / `206` + `If-None-Match` / `If-Match`), `HeadObject`, `DeleteObject`, `DeleteObjects` (batch XML POST), `CopyObject` (`x-amz-copy-source`) |
| **Listing** | `ListObjectsV2` (`list-type=2`, `prefix`, `delimiter`, `max-keys`, `continuation-token`, `start-after`) and `ListObjects` v1 fallback (`marker`) |
| **Multipart** | `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `AbortMultipartUpload`, `ListParts`, `ListMultipartUploads` |
| **Auth** | AWS Signature v4 headers, query-string presigned URLs (`GET` and `PUT`), multiple access keys |

### Explicitly out of scope for v1

- Virtual-hosted-style bucket subdomains (`bucket.s3.example.com`)
- Object versioning history API (`?versions`), object lock / retention, ACLs, IAM policy JSON, server-side encryption KMS (`SSE-KMS`), lifecycle rules XML
- Multi-account Google Drive striping or erasure coding

---

## 7. Minimal black-and-white Web UI (`/_ui`)

### Routing and collision safety

S3 bucket names only allow lowercase letters, digits, dots, and hyphens (`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`). Underscores are invalid in S3 bucket names, so mounting the Web UI at `/_ui` and its internal JSON API at `/_ui/api/*` never collides with any S3 bucket or key.

- `GET /` with an `Authorization` header (or `X-Amz-Algorithm` query param) routes to S3 `ListBuckets`.
- `GET /` from a browser with no S3 auth redirects (`302`) to `/_ui`.

### Visual design

- Pure monochrome palette: `#000000` background / `#ffffff` foreground (with a clean inverted light mode toggle `#ffffff` / `#000000`), `#222222` / `#e5e5e5` 1 px hairline borders, zero gradients, zero shadows, zero external CDN dependencies.
- System sans-serif for labels and monospace for keys, byte sizes, ETags, SHA-256 hashes, and timestamps.
- Strict security headers matching `gdproxy`'s discipline (`Content-Security-Policy` with per-request nonce, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Strict-Transport-Security`).

### Authentication and features

- **Login:** Sign in using a configured `UI_PASSWORD` secret (or any valid S3 Access Key + Secret Key). On login, the Worker sets an HMAC-SHA256 signed `HttpOnly; Secure; SameSite=Strict` session cookie valid for 24 hours.
- **Buckets view:** List buckets with object count and total bytes, create bucket, delete empty bucket.
- **Object browser:** Virtual folder navigation (`/` delimiter), prefix filter, breadcrumb trail, size, content type, ETag, and last modified time.
- **Uploader (supports 2 GB audiobooks from the browser):**
  - Files `< 64 MB` upload via a single `PUT` to `/_ui/api/upload` (or a generated presigned S3 `PUT` URL).
  - Files `>= 64 MB` automatically slice in the browser (`File.slice`) into **64 MB chunks** and upload via the S3 Multipart Upload flow using short-lived presigned URLs, with a progress bar, chunk counter, and cancel button (which calls `AbortMultipartUpload`).
- **Object drawer / preview:**
  - Inline `<img>` preview for photos.
  - Inline `<audio controls>` player for audiobooks (streaming via `Range` requests).
  - Actions: Download, Copy Presigned URL (`1h`, `24h`, `7d`), Copy/Rename key, Delete, inspect SHA-256 / ETag / chunk breakdown.
- **System status strip:** Displays total objects, total stored bytes, pending GC blobs, last catalog backup timestamp, and last integrity scrub result.

---

## 8. Project layout and configuration

The project uses `wrangler.jsonc` with `wrangler` (`npx wrangler dev`, `npx wrangler deploy`, `npx wrangler secret put <NAME>`, `npx wrangler tail`) and `@cloudflare/vitest-plugin` (with `vitest` v4). (`cf migrate` can convert `wrangler.jsonc` to `cloudflare.config.ts` later if desired.)

```text
~/work/gds3/
├── DESIGN.md                  # This document
├── wrangler.jsonc             # Worker, D1 binding, and 2 Cron triggers
├── vitest.config.ts           # Workers runtime test configuration
├── package.json
├── tsconfig.json
├── migrations/
│   └── 0001_init.sql          # D1 schema from Section 3
├── src/
│   ├── index.ts               # Fetch + scheduled entrypoints and top-level router
│   ├── env.ts                 # Typed bindings and validated config boundary
│   ├── util/
│   │   └── crypto.ts          # Web Crypto HMAC/SHA-256, pure-TS MD5, timingSafeEqual
│   ├── auth/
│   │   ├── sigv4.ts           # AWS Signature v4 verification + presigned URL signing
│   │   └── session.ts         # HMAC session cookie auth for /_ui
│   ├── drive/
│   │   ├── token.ts           # Google OAuth2 refresh with single-flight lock + backoff
│   │   └── client.ts          # Drive v3 resumable upload, Range download, delete, list, retry
│   ├── db/
│   │   └── catalog.ts         # All D1 queries, atomic batches, range chunk lookup, GC queries
│   ├── s3/
│   │   ├── xml.ts             # S3 XML response/error builders + minimal XML parser
│   │   ├── aws-chunked.ts     # TransformStream decoder for aws-chunked uploads
│   │   ├── range.ts           # HTTP Range header parser
│   │   ├── buckets.ts         # Bucket operations
│   │   ├── objects.ts         # Put, Get (Range), Head, Delete, DeleteObjects, Copy, ListV2
│   │   └── multipart.ts       # Create, UploadPart, Complete, Abort, ListParts, ListUploads
│   ├── maintenance/
│   │   ├── gc.ts              # Deferred blob GC + expired multipart cleanup + orphan sweep
│   │   ├── backup.ts          # Daily gzipped NDJSON catalog backup to Drive _catalog/
│   │   └── scrub.ts           # Random blob integrity verification against Drive
│   └── ui/
│       ├── html.ts            # Minimal black/white HTML/CSS/JS shell (with CSP nonce)
│       └── api.ts             # /_ui/api/* JSON handlers and presigned upload helpers
├── scripts/
│   ├── mock-drive-server.ts   # Local mock Drive v3 HTTP server for wrangler dev / E2E tests
│   └── restore-from-backup.ts # Standalone CLI to rebuild D1 or reassemble files from Drive backup
└── test/
    ├── foundation.test.ts     # Drive adapter, token refresh, D1 schema & grace-window tests
    ├── sigv4.test.ts          # AWS SigV4 vectors + real @aws-sdk/s3-request-presigner and aws4fetch tests
    ├── s3-objects.test.ts     # Real @aws-sdk/client-s3 + aws4fetch Put/Get/Range/Copy/Delete/ListV2 tests
    ├── multipart.test.ts      # Out-of-order parts, part overwrite, ETag math, concurrent complete, abort
    ├── gc-and-backup.test.ts  # Grace window, CopyObject shared blob safety, backup & restore roundtrip
    └── ui.test.ts             # Session auth, CSP headers, and /_ui API behavior
```

### Required Worker secrets and variables

| Name | Type | Purpose |
| :--- | :--- | :--- |
| `GDRIVE_CLIENT_ID` | Secret | Google Cloud OAuth2 client ID |
| `GDRIVE_CLIENT_SECRET` | Secret | Google Cloud OAuth2 client secret |
| `GDRIVE_REFRESH_TOKEN` | Secret | Google OAuth2 refresh token (`https://www.googleapis.com/auth/drive` scope) |
| `GDRIVE_ROOT_FOLDER_ID` | Var / Secret | Dedicated Drive folder ID for blobs and `_catalog/` |
| `S3_ACCESS_KEYS` | Secret | JSON map of `{ "<accessKeyId>": "<secretAccessKey>" }` |
| `UI_SESSION_SECRET` | Secret | 32-byte random hex key used to sign `/_ui` session cookies |
| `UI_PASSWORD_HASH` | Secret | Optional SHA-256 hex digest of admin Web UI password (or allow S3 keys) |
| `MAX_CHUNKS_PER_GET` | Var | Default `45` (Free plan subrequest guard; raise on Paid plan) |
| `S3_REGION` | Var | Default `us-east-1` |
| `GDRIVE_API_BASE` | Var (optional) | Override Drive API origin (default `https://www.googleapis.com`; used for local mock testing) |
| `GDRIVE_TOKEN_URL` | Var (optional) | Override OAuth token URL (default `https://oauth2.googleapis.com/token`; used for local mock testing) |

---

## 9. Phased implementation and verification plan

Each phase ends in a runnable, verified state before starting the next phase.

### Phase 1: Foundation, D1 schema, and Google Drive adapter
- Initialize project (`package.json`, `tsconfig.json`, `cloudflare.config.ts`, `migrations/0001_init.sql`).
- Implement `drive/token.ts` (OAuth refresh with single-flight dedupe + backoff) and `drive/client.ts` (resumable streaming upload returning `{ id, size, md5Checksum, sha256Checksum }`, `Range` download, idempotent delete, retry on `429`/`5xx`).
- Implement `db/catalog.ts` with typed D1 queries and atomic `batch()` helpers.
- **Verification:** Unit tests with a fake in-memory Drive server + local D1 proving streaming upload, checksum mismatch rejection + rollback, and atomic overwrite grace-window behavior.

### Phase 2: AWS SigV4 and core S3 operations
- Implement `auth/sigv4.ts` (header verification, presigned URL verification and generation, clock skew checks).
- Implement `s3/xml.ts`, `s3/aws-chunked.ts`, `s3/buckets.ts`, and `s3/objects.ts` (`ListBuckets`, `CreateBucket`, `HeadBucket`, `DeleteBucket`, `PutObject`, `GetObject` with full + `Range` seeking, `HeadObject`, `DeleteObject`, `DeleteObjects`, `CopyObject`, `ListObjectsV2`, `ListObjects`).
- **Verification:** Vitest suite using the real `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, and `aws4fetch` libraries against the Worker (to catch URL-encoding, header canonicalization, and presigned URL edge cases), plus end-to-end checks with real `aws` CLI and `rclone` commands against the local Worker (`cf dev`) with a mock Drive backend (including a 15 MB photo upload, byte-range reads, copy, prefix listing, and delete).

### Phase 3: Multipart upload (200 MB to 2 GB audiobooks)
- Implement `s3/multipart.ts` (`CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `AbortMultipartUpload`, `ListParts`, `ListMultipartUploads`).
- Enforce atomic `state = 'completing'` guard, S3 multipart ETag calculation, multi-chunk `Range` stitching in `GetObject`, and the `MAX_CHUNKS_PER_GET` Free-plan guard.
- **Verification:** Vitest tests using `@aws-sdk/client-s3` covering out-of-order parallel part uploads, overwriting a part before completion, concurrent `CompleteMultipartUpload` race, `AbortMultipartUpload` cleanup, cross-chunk `Range` reads, and real `rclone` / `aws s3 cp` multipart transfer with `--s3-chunk-size 64M`.

### Phase 4: Garbage collection, catalog backup, and recovery
- Implement `maintenance/gc.ts`, `maintenance/backup.ts`, `maintenance/scrub.ts`, and `scripts/restore-from-backup.ts`.
- Wire the two Cron triggers in `src/index.ts` and `cloudflare.config.ts`.
- **Verification:** Trigger scheduled handlers locally to prove (a) blobs stay alive during the 10-minute grace window, (b) `CopyObject` shared blobs are never deleted while either key lives, (c) expired multipart uploads clean up, (d) catalog backup round-trips cleanly into a fresh D1 database, and (e) scrubber detects a simulated missing Drive file.

### Phase 5: Minimal black-and-white Web UI (`/_ui`)
- Implement `auth/session.ts`, `ui/api.ts`, and `ui/html.ts` with bucket management, virtual-folder browsing, 64 MB browser multipart uploader with progress/cancel, inline photo viewer, inline audio player (`Range` seek), presigned URL generator, and system health strip.
- **Verification:** Automated tests for auth and CSP headers, plus visual inspection of desktop and mobile screenshots against the running dev server (`agent-browser`) checking monochrome contrast, layout, spacing, and overflow.

### Phase 6: Deployment and live Google Drive smoke test
- Provision D1 database, set Worker secrets, deploy to Cloudflare, and run a real smoke test with a photo (~15 MB), a multi-chunk audio file (> 150 MB), Range seeking, presigned URL access, Web UI upload/playback, and a live Cron GC + backup run.
