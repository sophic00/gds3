# Data model and invariants

Cloudflare D1 stores all object metadata, chunk mappings, multipart upload state, and maintenance bookkeeping. The initial schema lives in [0001_init.sql](../migrations/0001_init.sql), and all query logic lives in `Catalog` inside [catalog.ts](../src/db/catalog.ts).

## D1 tables

All timestamp columns store Unix epoch milliseconds as `INTEGER`. All binary MD5 and SHA-256 checksums are lowercase hexadecimal strings.

### `buckets`

Stores S3 buckets:

| Column | Type | Notes |
| :--- | :--- | :--- |
| `name` | `TEXT PRIMARY KEY` | Validated against S3 bucket naming rules |
| `created_at` | `INTEGER NOT NULL` | Creation timestamp in epoch ms |

### `blobs`

Tracks immutable Google Drive files managed by `gds3`:

| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `TEXT PRIMARY KEY` | Internal UUID for the blob |
| `drive_file_id` | `TEXT NOT NULL UNIQUE` | Google Drive file ID |
| `size` | `INTEGER NOT NULL` | Byte length reported by Drive |
| `md5` | `TEXT NOT NULL` | Lowercase hex MD5 digest |
| `sha256` | `TEXT NOT NULL` | Lowercase hex SHA-256 digest |
| `created_at` | `INTEGER NOT NULL` | Creation timestamp in epoch ms |
| `gc_after` | `INTEGER` | Earliest epoch ms when garbage collection may delete the blob (`NULL` when active) |

Partial index `idx_blobs_gc` indexes `gc_after` where `gc_after IS NOT NULL`.

### `objects`

Stores the active version of each `(bucket, key)`:

| Column | Type | Notes |
| :--- | :--- | :--- |
| `bucket` | `TEXT NOT NULL` | Foreign key to `buckets(name)` |
| `key` | `TEXT NOT NULL` | Object key (`PRIMARY KEY (bucket, key)`) |
| `version_id` | `TEXT NOT NULL UNIQUE` | UUID generated on each write or copy |
| `size` | `INTEGER NOT NULL` | Total object size in bytes |
| `etag` | `TEXT NOT NULL` | Hex MD5 for single-part objects or `<hex>-<partCount>` for multipart objects |
| `content_type` | `TEXT NOT NULL` | Defaults to `'application/octet-stream'` |
| `content_encoding` | `TEXT` | Stored encoding after stripping `aws-chunked` |
| `content_disposition` | `TEXT` | Optional HTTP `Content-Disposition` header |
| `cache_control` | `TEXT` | Optional HTTP `Cache-Control` header |
| `user_metadata` | `TEXT NOT NULL` | JSON object of lowercase `x-amz-meta-*` values, defaults to `'{}'` |
| `is_multipart` | `INTEGER NOT NULL` | `0` for single-part objects, `1` for multipart objects |
| `part_count` | `INTEGER NOT NULL` | `0` for 0-byte objects, `1` for single-part objects, `N` for multipart objects |
| `created_at` | `INTEGER NOT NULL` | Commit timestamp in epoch ms |

### `object_parts`

Maps an object `version_id` to an ordered list of blobs and byte spans:

| Column | Type | Notes |
| :--- | :--- | :--- |
| `version_id` | `TEXT NOT NULL` | Matches `objects.version_id` (`PRIMARY KEY (version_id, part_number)`) |
| `part_number` | `INTEGER NOT NULL` | `1`-based part index |
| `blob_id` | `TEXT NOT NULL` | Foreign key to `blobs(id)` |
| `byte_offset` | `INTEGER NOT NULL` | Starting byte offset within the object |
| `byte_length` | `INTEGER NOT NULL` | Byte length of this part |

Indexes `idx_object_parts_blob (blob_id)` and `idx_object_parts_offset (version_id, byte_offset)` accelerate garbage collection checks and range lookups.

### `multipart_uploads` and `multipart_parts`

Tracks in-progress multipart uploads with a 24-hour expiration (`MULTIPART_EXPIRY_MS = 86_400_000`):

- **`multipart_uploads`:** Keyed by `upload_id` with `bucket`, `key`, object headers, `state` (`'open'`, `'completing'`, or `'aborted'`), `completing_at`, `created_at`, and `expires_at`. Indexed by `idx_multipart_bucket_key (bucket, key)` and `idx_multipart_expires (expires_at)`.
- **`multipart_parts`:** Keyed by `(upload_id, part_number)` with `blob_id` (referencing `blobs(id)`), `size`, `etag`, and `uploaded_at`. Deleting a row from `multipart_uploads` cascades to `multipart_parts`. Indexed by `idx_multipart_parts_blob (blob_id)`.

### `system_meta`

Stores key-value operational state as `(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`. Maintenance jobs write the following keys:

| Key | Written by | Value format |
| :--- | :--- | :--- |
| `catalog_folder_id` | `runCatalogBackup` | Drive folder ID for `_catalog` |
| `last_backup_at` | `runCatalogBackup` | Epoch ms string of the latest backup |
| `last_backup_file` | `runCatalogBackup` | Latest snapshot filename (`catalog-YYYY-MM-DD.ndjson.gz`) |
| `last_gc_at` | `runGc` | Epoch ms string of the latest GC run |
| `last_gc_deleted` | `runGc` | Number of deleted blobs as a string |
| `last_orphan_sweep_at` | `runOrphanSweep` | Epoch ms string of the latest orphan sweep |
| `last_orphan_deleted` | `runOrphanSweep` | Number of deleted untracked Drive files as a string |
| `last_scrub_at` | `runIntegrityScrub` | Epoch ms string of the latest scrub |
| `last_scrub_status` | `runIntegrityScrub` | JSON `ScrubRunSummary` (`{ checked, ok, issues }`) |

## Query and concurrency invariants

### Lexicographic prefix listing

`PRIMARY KEY (bucket, key)` orders keys in UTF-8 byte order. `listObjectsPage` computes an exclusive upper bound with `nextPrefixUpperBound(prefix)` and runs range queries (`key >= ? AND key < ?`) instead of `LIKE`.

When `delimiter` is set and a key matches `prefix + ... + delimiter`, the Worker emits that common prefix and jumps the cursor past its entire subtree using `nextPrefixUpperBound(commonPrefix)`. Pagination tokens encode `{ k, gte }` as base64url JSON.

### D1 bound-parameter limits

D1 caps bound parameters per SQL statement at 100. `Catalog` chunks multi-row `object_parts` inserts to `MAX_INSERT_PART_ROWS = 16` rows (80 parameters) per statement and chunks `IN (...)` clauses to `MAX_IN_PARAMS = 80` parameters.

### Reference safety and grace windows

`CopyObject` creates new `object_parts` rows pointing to the same `blob_id` rows without duplicating Drive files, then clears `gc_after = NULL` on those blobs to protect self-copies. Rather than tracking manual reference counts, garbage collection sets `gc_after` using a monotonic maximum (`MAX(COALESCE(gc_after, 0), new_grace)`) and deletes a blob only when `NOT EXISTS` in both `object_parts` and `multipart_parts`:

| Operation | Grace constant | Duration |
| :--- | :--- | :--- |
| Replace or delete object | `OBJECT_GC_GRACE_MS` | `600_000` ms (10 minutes) |
| Replace or abort multipart part | `MULTIPART_GC_GRACE_MS` | `60_000` ms (1 minute) |
| Expire stale multipart upload | Immediate | `now` (`0` added delay) |
| Failed cleanup of rejected upload | Immediate | `0` |

### Multipart completion locking

`acquireMultipartCompleteLock` atomically transitions `multipart_uploads.state` from `'open'` to `'completing'` using `UPDATE ... RETURNING`. A `'completing'` row becomes stale after `60_000` ms (`staleThreshold = now - 60_000`). If validation or commit fails before completion, `completeMultipartUpload` releases the lock back to `'open'` in a `finally` block.

## Google Drive layout

Inside `GDRIVE_ROOT_FOLDER_ID`, `gds3` stores two kinds of entries:

- **Blob files:** Flat binary files directly under `GDRIVE_ROOT_FOLDER_ID` named `blob_<blob_id>` with `appProperties: { gds3_blob: "<blob_id>" }`.
- **Catalog backups:** One `_catalog` subfolder holding daily gzipped NDJSON snapshots named `catalog-YYYY-MM-DD.ndjson.gz` with `appProperties: { gds3_catalog: "YYYY-MM-DD" }`.
