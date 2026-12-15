# Google Drive client and scheduled maintenance

`gds3` delegates OAuth token management and Drive v3 calls to [token.ts](../src/drive/token.ts) and [client.ts](../src/drive/client.ts), and runs periodic cleanup, backup, and integrity checks via Cloudflare Cron Triggers wired in [index.ts](../src/index.ts).

## Google OAuth2 token provider

`GoogleTokenProvider` in [token.ts](../src/drive/token.ts) exchanges `GDRIVE_REFRESH_TOKEN` at `GDRIVE_TOKEN_URL` (default `https://oauth2.googleapis.com/token`):

- **Module-level cache and deduplication:** Caches tokens in memory keyed by `${tokenUrl}|${clientId}|${refreshToken}` and shares a single `inFlight` promise across concurrent callers.
- **Refresh margin:** Refreshes cached tokens `60_000` ms (`EXPIRY_MARGIN_MS`) before expiration.
- **Retries:** Retries `429`, `5xx`, and network errors up to `3` attempts (`MAX_ATTEMPTS`) with exponential backoff of `150 * 2^(attempt - 1)` ms. Non-retryable `4xx` responses throw `TokenRefreshError` immediately.
- **Invalidation:** `invalidate()` clears the cached token entry so a `401` response from Drive triggers one immediate token refresh.

## Google Drive v3 client

`DriveClient` in [client.ts](../src/drive/client.ts) passes `supportsAllDrives=true` on every request so both My Drive folders and Shared Drives work consistently.

### Upload and download behavior

`DriveClient` provides four main file operations:

- **Resumable upload (`uploadBlob`):**
  1. Sends `POST /upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,size,md5Checksum,sha256Checksum` with `name: "blob_<blobId>"` (or custom name), `parents`, and `appProperties`.
  2. Streams the payload with `PUT` to the returned `Location` session URL using `duplex: "half"` for `ReadableStream` bodies. Step 2 does not retry automatically because `ReadableStream` bodies are single-use.
  3. Parses `{ id, size, md5Checksum, sha256Checksum }` from the response and throws `DriveError` if either checksum is missing.
- **Range download (`downloadRange`):** Requests `GET /drive/v3/files/<id>?alt=media&supportsAllDrives=true` with an optional `Range: bytes=<start>-<end>` header and `AbortSignal`.
- **Delete (`deleteFile`):** Issues `DELETE /drive/v3/files/<id>?supportsAllDrives=true` and treats `404` as success so garbage collection retries are idempotent.
- **Metadata and listing (`getFileMetadata`, `listFiles`, `ensureFolder`):** Reads file attributes, queries Drive with `includeItemsFromAllDrives=true`, and looks up or creates folders such as `_catalog`.

### Request retry rules

`fetchAuthed` retries Step 1 upload initialization, downloads, deletes, metadata lookups, and file listings up to `3` attempts (`MAX_RETRIES`):

- On `401`, invalidates the cached OAuth token once and retries.
- On `429`, `5xx`, or network exceptions, waits for an integer `Retry-After` header (capped at `3000` ms) or `150 * 2^(attempt - 1)` ms before retrying.

## Scheduled Cron jobs

[wrangler.jsonc](../wrangler.jsonc) defines two Cron triggers, dispatched by `scheduled()` in [index.ts](../src/index.ts):

| Cron schedule | Handler sequence | Purpose |
| :--- | :--- | :--- |
| `*/15 * * * *` | `runGc` | Expires stale multipart uploads and deletes eligible blobs |
| `0 3 * * *` | `runCatalogBackup`, `runIntegrityScrub`, `runOrphanSweep` | Backs up D1 catalog, verifies sampled blobs, and removes old untracked Drive files |

### Deferred garbage collection (`runGc`)

Defined in [gc.ts](../src/maintenance/gc.ts), `runGc` runs these steps on every 15-minute invocation:

1. Expires up to `50` `multipart_uploads` rows where `expires_at <= now`, marking their part blobs `gc_after = now` (preserving any larger `gc_after`) and deleting the expired upload rows.
2. Clears `gc_after = NULL` on any `blobs` row still referenced by `object_parts` or `multipart_parts`.
3. Queries up to `25` blobs (`GC_BATCH_SIZE`) where `gc_after <= now` and no `object_parts` or `multipart_parts` reference exists.
4. Calls `drive.deleteFile` for each eligible blob, then executes `catalog.deleteBlobIfUnreferenced` in D1 only after Drive confirms deletion.
5. Writes `last_gc_at` and `last_gc_deleted` into `system_meta`.

### Daily catalog backup (`runCatalogBackup`)

Defined in [backup.ts](../src/maintenance/backup.ts), `runCatalogBackup` exports a full metadata snapshot to Google Drive:

1. Resolves `_catalog` folder ID from `system_meta.catalog_folder_id`, verifying it exists and is not trashed, or calls `drive.ensureFolder("_catalog")`.
2. Exports `buckets`, `blobs`, `objects`, and `object_parts` in `500`-row pages as NDJSON lines (`{ table, row }`) and compresses them with `CompressionStream("gzip")`.
3. Computes local MD5 and SHA-256 digests of the compressed archive, uploads `catalog-YYYY-MM-DD.ndjson.gz` into `_catalog`, and verifies `size`, `md5Checksum`, and `sha256Checksum` against Drive's response.
4. Deletes any previous same-day backup file and prunes `catalog-YYYY-MM-DD.ndjson.gz` snapshots older than `14` days (`RETENTION_DAYS`).
5. Writes `last_backup_at` and `last_backup_file` into `system_meta`.

### Daily integrity scrub (`runIntegrityScrub`)

Defined in [scrub.ts](../src/maintenance/scrub.ts), `runIntegrityScrub` checks active metadata against Drive:

1. Samples up to `15` distinct active blobs (`SCRUB_SAMPLE_LIMIT`) referenced by `object_parts` via `ORDER BY RANDOM()`.
2. Calls `drive.getFileMetadata` for each sampled blob and records issues with reason `missing`, `trashed`, `size_mismatch`, `sha256_mismatch`, or `error`.
3. Stores `{ checked, ok, issues }` JSON in `system_meta.last_scrub_status` and the timestamp in `system_meta.last_scrub_at`.

### Daily orphan sweep (`runOrphanSweep`)

Defined in [gc.ts](../src/maintenance/gc.ts), `runOrphanSweep` removes untracked blobs left behind by mid-upload Worker crashes:

1. Lists up to `100` non-trashed files inside `GDRIVE_ROOT_FOLDER_ID` with `appProperties has { key='gds3_blob' }` and `createdTime` older than `24` hours (`ORPHAN_MIN_AGE_MS`).
2. Checks `blobs.drive_file_id` in D1 and deletes up to `15` missing Drive file IDs (`ORPHAN_SWEEP_DELETE_CAP`) per run.
3. Writes `last_orphan_sweep_at` and `last_orphan_deleted` into `system_meta`.

## Backup recovery CLI

[restore-from-backup.ts](../scripts/restore-from-backup.ts) reads a downloaded `catalog-YYYY-MM-DD.ndjson.gz` file in two modes:

- **`--mode sql`:** Generates `INSERT OR REPLACE` SQL statements for `buckets`, `blobs`, `objects`, and `object_parts` in dependency order.
- **`--mode extract`:** Downloads referenced blob parts directly from Google Drive using OAuth environment variables, verifies each part's SHA-256 against the backup record, guards against path traversal, and reassembles objects on local disk.
