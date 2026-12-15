# Web UI reference

`gds3` serves a monochrome browser interface at `/_ui` from [html.ts](../src/ui/html.ts) and a JSON API under `/_ui/api/` from [api.ts](../src/ui/api.ts).

## Routing and collision safety

S3 bucket names in [buckets.ts](../src/s3/buckets.ts) cannot contain underscores, so mounting the interface at `/_ui` and `/_ui/api/` never collides with valid S3 buckets or keys:

- `GET /_ui` and `GET /_ui/` return the HTML, CSS, and JavaScript application.
- Requests starting with `/_ui/api/` dispatch to `handleUiApi`.
- Any other path under `/_ui/` returns `404 Not Found`.
- `GET /` and `HEAD /` without an `Authorization` header or `X-Amz-Algorithm` parameter redirect (`302`) to `/_ui`.

## Security headers and CSP

`buildUiHtmlResponse` in [html.ts](../src/ui/html.ts) serves zero external CDN assets and enforces these headers:

- `Content-Security-Policy` with a per-request 16-byte random hex nonce for `<style>` and `<script>`: `default-src 'none'`, `script-src 'nonce-<hex>'`, `style-src 'nonce-<hex>'`, `img-src 'self' data: blob:`, `media-src 'self' blob:`, `connect-src 'self'`, `base-uri 'none'`, `form-action 'self'`, `frame-ancestors 'none'`.
- `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `X-Frame-Options: DENY`.
- `Strict-Transport-Security: max-age=31536000; includeSubDomains` when the request URL uses `https:`.

## Authentication and CSRF protection

Session handling lives in [session.ts](../src/auth/session.ts):

- **Login modes:** `POST /_ui/api/login` verifies either `{ password }` against `UI_PASSWORD_HASH` (SHA-256 hex) when configured, or `{ accessKeyId, secretAccessKey }` against `S3_ACCESS_KEYS`. When `UI_PASSWORD_HASH` is unset, the login screen selects the **S3 Keys** tab automatically.
- **Session cookie:** Sets `gds3_session` as `<base64url(payload)>.<base64url(hmacSha256)>` signed with `UI_SESSION_SECRET`, using attributes `HttpOnly; SameSite=Strict; Path=/_ui; Max-Age=86400` plus `Secure` over `https:`.
- **Presign key selection:** Sessions created with S3 keys sign presigned URLs using that `accessKeyId`. Password sessions sign with the first entry in `S3_ACCESS_KEYS`.
- **CSRF check:** Every non-`GET`, non-`HEAD` request to `/_ui/api/*` must send `X-GDS3-CSRF: 1` or fail with `403 Missing CSRF header`.

## Browser behavior and upload flows

The client UI supports dark (`#000000` background, `#ffffff` text) and light (`#ffffff` background, `#000000` text) themes persisted in `localStorage` under `gds3_theme`.

- **Status strip and scrub banner:** Reads `GET /_ui/api/status` to show object count, total bytes, pending GC blobs, and last backup timestamp. If `lastScrub.issues` is non-empty, a top banner reports the issue count.
- **Single-part browser uploads:** Files smaller than `64 MiB` (`64 * 1024 * 1024` bytes) request a 1-hour presigned S3 `PUT` URL from `POST /_ui/api/buckets/:bucket/presign` and upload directly via `XMLHttpRequest`.
- **Multipart browser uploads:** Files at or above `64 MiB` slice via `File.slice` into sequential `64 MiB` chunks, create an upload via `multipart/create`, sign each part with `multipart/presign-part`, upload each part via `XMLHttpRequest`, and finish with `multipart/complete`. Clicking **Cancel** aborts the active `XMLHttpRequest` and calls `multipart/abort`.
- **Object inspector drawer:** Shows inline `<img>` previews for image types and `<audio controls preload="metadata">` playback backed by HTTP `Range` requests on `/content`. Provides **Download**, **Presign 1h**, **Presign 24h**, **Presign 7d**, **Copy**, **Rename**, **Delete**, and a per-part SHA-256 table.

## JSON API endpoints

Every endpoint below except `/login`, `/logout`, and `/session` requires a valid `gds3_session` cookie.

| Method and path | Purpose | Notes |
| :--- | :--- | :--- |
| `POST /_ui/api/login` | Authenticate user and set cookie | Requires `X-GDS3-CSRF: 1` |
| `POST /_ui/api/logout` | Clear `gds3_session` cookie | Requires `X-GDS3-CSRF: 1` |
| `GET /_ui/api/session` | Return session state | Returns `{ authenticated, sub, passwordEnabled }` |
| `GET /_ui/api/status` | Fetch system metrics and buckets | Includes `stats`, `buckets`, and `system_meta` timestamps |
| `POST /_ui/api/buckets` | Create a bucket | Validates S3 bucket naming rules |
| `DELETE /_ui/api/buckets/:bucket` | Delete an empty bucket | Returns `409` when objects or open multipart uploads exist |
| `GET /_ui/api/buckets/:bucket/objects` | List objects and prefixes | Defaults `delimiter=/` and caps `maxKeys` at `200` |
| `GET /_ui/api/buckets/:bucket/object` | Inspect object and part metadata | Requires `key` query param |
| `DELETE /_ui/api/buckets/:bucket/object` | Delete an object | Requires `key` query param |
| `GET` or `HEAD /_ui/api/buckets/:bucket/content` | Stream object bytes | Supports `Range` and `download=1` (`Content-Disposition: attachment`) |
| `POST /_ui/api/buckets/:bucket/presign` | Generate presigned S3 URL | Allows `GET` or `PUT` and `expiresSeconds` of `3600`, `86400`, or `604800` |
| `POST /_ui/api/buckets/:bucket/copy` | Copy or rename an object | Set `deleteSource: true` to rename |
| `POST /_ui/api/buckets/:bucket/multipart/create` | Start browser multipart upload | Returns `{ uploadId, key }` |
| `POST /_ui/api/buckets/:bucket/multipart/presign-part` | Presign `UploadPart` URL | Issues a 1-hour presigned `PUT` URL for `partNumber` (`1..10000`) |
| `POST /_ui/api/buckets/:bucket/multipart/complete` | Complete multipart upload | Sorts parts ascending and delegates to `completeMultipartUpload` |
| `POST /_ui/api/buckets/:bucket/multipart/abort` | Abort multipart upload | Marks uploaded part blobs for GC and removes upload state |
