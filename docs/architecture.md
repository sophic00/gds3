# System architecture

`gds3` is a self-hosted, S3-compatible object storage gateway that runs on a Cloudflare Worker and stores object bytes in Google Drive. Cloudflare D1 owns the bucket namespace, object keys, multipart upload state, chunk maps, and checksums.

## Core components

The system splits metadata from immutable binary storage across three layers:

- **Cloudflare Worker (`src/index.ts`):** Handles HTTP routing, AWS Signature v4 verification, Web UI session authentication, streaming uploads and downloads, and scheduled Cron tasks.
- **Cloudflare D1 (`src/db/catalog.ts`):** Stores buckets, objects, part mappings, active multipart uploads, deferred garbage collection timestamps, and maintenance metadata in SQLite.
- **Google Drive API v3 (`src/drive/client.ts`):** Stores immutable binary blobs inside one root folder (`GDRIVE_ROOT_FOLDER_ID`) and daily catalog backups inside a `_catalog` subfolder.

```mermaid
flowchart TD
    S3Client["S3 clients (aws CLI, rclone, SDKs)"] -->|"HTTPS + SigV4 or Presigned URL"| Worker["Cloudflare Worker (src/index.ts)"]
    Browser["Browser (Web UI at /_ui)"] -->|"HTTPS + Session Cookie"| Worker

    subgraph Cloudflare["Cloudflare Runtime"]
        Worker --> D1["Cloudflare D1 (SQLite catalog)"]
        CronGC["Cron: */15 * * * *"] -->|"GC + multipart expiry"| Worker
        CronDaily["Cron: 0 3 * * *"] -->|"Backup + scrub + orphan sweep"| Worker
    end

    Worker -->|"Resumable upload, Range GET, DELETE"| Drive["Google Drive API v3 (flat blobs + _catalog)"]
```

## Design guarantees and tradeoffs

Every architectural choice favors low Worker memory usage, low CPU time, and atomic metadata transitions over in-place blob mutation.

### Integrity

Google Drive computes `size`, `md5Checksum`, and `sha256Checksum` server-side for every uploaded binary file. Before committing metadata to D1, `uploadAndVerifyStream` in [objects.ts](../src/s3/objects.ts) checks Drive's response against any client-provided byte length, signed `x-amz-content-sha256` hex digest, `x-amz-checksum-sha256` header or trailer, and `Content-MD5` header. On any mismatch, the Worker deletes the uploaded Drive file immediately or schedules it for garbage collection if the delete fails.

This design avoids buffering or hashing large payloads inside the Worker. Integrity between upload and download relies on Google Drive's stored checksums plus the daily 15-blob random metadata scrub.

### Consistency

Blobs in Google Drive are immutable files named `blob_<uuid>`. Every `PutObject`, `CopyObject`, and `CompleteMultipartUpload` writes any required new blobs to Drive first, then updates `objects` and `object_parts` atomically in one D1 `batch()` transaction. Reads and listings see either the previous version or the complete new version, never partial writes.

### Reliability and durability

D1 holds the authoritative object index, while the daily Cron job exports `buckets`, `blobs`, `objects`, and `object_parts` to `_catalog/catalog-YYYY-MM-DD.ndjson.gz` in Google Drive. You can rebuild D1 or reassemble files directly from Google Drive using [restore-from-backup.ts](../scripts/restore-from-backup.ts) even if your D1 database is lost. Because all blob data lives in one Google account, treat a single Drive account as one storage provider rather than a multi-region replica.

### Availability and limits

Reads stream directly from Google Drive using `ReadableStream` and HTTP `Range` requests, without buffering whole objects in Worker memory. Because Google Drive enforces per-user burst rate limits and daily upload quotas, heavy parallel transfers can receive `503 SlowDown` when Drive returns `429` or `5xx` responses after retries.

## Cloudflare Free plan constraints

The implementation targets Cloudflare Free plan limits while supporting multi-gigabyte objects via multipart chunks:

| Resource | Cloudflare Free limit | Design budget in `gds3` | Code constraint |
| :--- | :--- | :--- | :--- |
| Upload request body | 100 MB | Keep single `PUT` uploads at or below 95 MB and use 64 MiB multipart chunks | Cloudflare edge rejects single request bodies above 100 MB |
| Download response body | Unbounded stream | Streams via `ReadableStream` | [streamObjectParts](../src/s3/objects.ts) pipes chunks sequentially without `.arrayBuffer()` |
| Worker memory | 128 MB | Low constant stream buffers | Upload and download bodies never buffer full objects in memory |
| CPU time | 10 ms per invocation | Minimal JS hashing | Drive hashes object bytes while the Worker only runs SigV4 and small `aws-chunked` framing |
| Subrequests | 50 per invocation | 2 per upload, 1 per range chunk | `MAX_CHUNKS_PER_GET` defaults to `45` and rejects larger full-object reads with `503 SlowDown` |
| Cron triggers | 5 per account | 2 triggers | `wrangler.jsonc` registers `*/15 * * * *` and `0 3 * * *` |

## Repository layout

You can regenerate the tracked project file list with `find . -maxdepth 3 -not -path '*/.*' -not -path './node_modules*' | sort`. The repository contains the Worker source, D1 migration, helper scripts, and test suite:

```text
.
├── DESIGN.md
├── docs/
│   ├── architecture.md
│   ├── configuration.md
│   ├── data-model.md
│   ├── deploy.md
│   ├── drive-and-maintenance.md
│   ├── operations.md
│   ├── s3-api.md
│   └── web-ui.md
├── LICENSE
├── migrations/
│   └── 0001_init.sql
├── package.json
├── package-lock.json
├── README.md
├── scripts/
│   ├── mock-drive-server.ts
│   └── restore-from-backup.ts
├── src/
│   ├── auth/
│   │   ├── session.ts
│   │   └── sigv4.ts
│   ├── db/
│   │   └── catalog.ts
│   ├── drive/
│   │   ├── client.ts
│   │   └── token.ts
│   ├── env.ts
│   ├── index.ts
│   ├── maintenance/
│   │   ├── backup.ts
│   │   ├── gc.ts
│   │   └── scrub.ts
│   ├── s3/
│   │   ├── aws-chunked.ts
│   │   ├── buckets.ts
│   │   ├── multipart.ts
│   │   ├── objects.ts
│   │   ├── range.ts
│   │   └── xml.ts
│   ├── ui/
│   │   ├── api.ts
│   │   └── html.ts
│   └── util/
│       └── crypto.ts
├── test/
│   ├── foundation.test.ts
│   ├── gc-and-backup.test.ts
│   ├── helpers/
│   │   ├── db.ts
│   │   ├── fake-drive.ts
│   │   └── s3-client.ts
│   ├── multipart.test.ts
│   ├── s3-objects.test.ts
│   ├── sigv4.test.ts
│   └── ui.test.ts
├── tsconfig.json
├── vitest.config.ts
└── wrangler.jsonc
```
