# S3 API reference

`gds3` exposes a path-style S3 HTTP API from [index.ts](../src/index.ts), backed by AWS Signature v4 authentication in [sigv4.ts](../src/auth/sigv4.ts) and the S3 handlers under [src/s3/](../src/s3/).

## Request routing and path rules

Top-level routing follows these rules:

- `GET /` and `HEAD /` without an `Authorization` header or `X-Amz-Algorithm` query parameter redirect (`302`) to `/_ui`.
- Requests under `/_ui` route to the Web UI shell and JSON API documented in [web-ui.md](web-ui.md).
- All other requests require AWS Signature v4 authentication and parse `/<bucket>/<key>` using `decodeURIComponent`.
- Malformed percent encoding returns `400 InvalidURI`.

## Authentication (AWS Signature v4)

`verifySigV4` in [sigv4.ts](../src/auth/sigv4.ts) accepts both `Authorization: AWS4-HMAC-SHA256 ...` headers and presigned query parameters (`X-Amz-Algorithm=AWS4-HMAC-SHA256`):

- **Credential scope:** Requires `service` equal to `s3` and terminator equal to `aws4_request`.
- **Key lookup:** Looks up the access key ID in `S3_ACCESS_KEYS` and returns `403 InvalidAccessKeyId` when missing.
- **Clock skew:** Rejects timestamps outside a 15-minute window (`MAX_CLOCK_SKEW_MS = 900_000`) with `403 RequestTimeTooSkewed`. Header auth accepts `x-amz-date` (`YYYYMMDDTHHMMSSZ`) or `Date`.
- **Signed headers:** Requires `host` inside `SignedHeaders`. If the `Host` header is absent on the `Request`, the verifier falls back to `url.host`.
- **Presigned limits:** Requires `X-Amz-Expires` to be an integer from `1` to `604800` (7 days) and signs using `UNSIGNED-PAYLOAD`.
- **Signature verification:** Compares the computed hex signature against the provided signature using `timingSafeEqualStrings` and returns `403 SignatureDoesNotMatch` on mismatch.

## Payload verification and `aws-chunked`

To stay within Cloudflare's 10 ms CPU budget, the Worker avoids hashing large request bodies in JavaScript and delegates SHA-256 and MD5 computation to Google Drive on upload:

| `x-amz-content-sha256` mode | Behavior in `uploadAndVerifyStream` |
| :--- | :--- |
| `UNSIGNED-PAYLOAD` | Streams `request.body` to Google Drive. Checks `Content-Length`, `Content-MD5`, and `x-amz-checksum-sha256` against Drive's response if present. |
| 64-character hex SHA-256 | Verifies the header signature with that hash, streams `request.body` to Drive, and compares Drive's `sha256Checksum` (`400 XAmzContentSHA256Mismatch` on mismatch). |
| `STREAMING-*` or `Content-Encoding: aws-chunked` | Strips chunk framing via `createAwsChunkedDecoder` in [aws-chunked.ts](../src/s3/aws-chunked.ts), reads expected byte length from `x-amz-decoded-content-length`, strips `aws-chunked` from stored `content_encoding`, and verifies any trailing `x-amz-checksum-sha256` (`400 BadDigest` on mismatch). |

The `aws-chunked` decoder caps each chunk header or trailer line at `8192` bytes. When an uploaded Drive blob fails any length or checksum check, `cleanupOrphanDriveBlob` deletes the Drive file immediately or inserts a `blobs` row with `gc_after = 0` if deletion fails. Drive `429` or `5xx` upload failures return `503 SlowDown`.

## Supported S3 operations

### Service and bucket operations

Bucket names are validated by `isValidBucketName` in [buckets.ts](../src/s3/buckets.ts): 3 to 63 characters matching `^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`, with no `..`, `.-`, `-.`, or IPv4 dotted quads.

| Operation | HTTP request | Implementation notes |
| :--- | :--- | :--- |
| `ListBuckets` | `GET /` | Lists all buckets ordered by `name ASC`. |
| `CreateBucket` | `PUT /:bucket` | Validates bucket name, inserts with `INSERT OR IGNORE`, and returns `200 OK` with `Location: /<bucket>`. |
| `HeadBucket` | `HEAD /:bucket` | Returns `200 OK` with `x-amz-bucket-region` set to `S3_REGION`, or `404 NoSuchBucket`. |
| `GetBucketLocation` | `GET /:bucket?location` | Returns `<LocationConstraint>` containing `S3_REGION`, or an empty constraint for `us-east-1`. |
| `DeleteBucket` | `DELETE /:bucket` | Deletes only when no `objects` or `multipart_uploads` rows exist (`409 BucketNotEmpty` otherwise). |

### Object and listing operations

| Operation | HTTP request | Implementation notes |
| :--- | :--- | :--- |
| `PutObject` | `PUT /:bucket/:key` | Zero-byte payloads commit directly to D1 (`part_count = 0`, `etag = d41d8cd98f00b204e9800998ecf8427e`) without calling Drive. Non-empty payloads stream to Drive and commit atomically in D1, setting a 10-minute `gc_after` on any replaced version's blobs. |
| `CopyObject` | `PUT /:bucket/:key` (`x-amz-copy-source`) | Copies metadata and `object_parts` pointers in D1 with zero Drive byte transfer. Supports `x-amz-metadata-directive` (`COPY` default or `REPLACE`) and clears `gc_after` on referenced blobs. |
| `GetObject` | `GET /:bucket/:key` | Supports single byte ranges (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`), `If-Match`, `If-None-Match`, and `response-content-*` query overrides. Multi-range `Range` headers are ignored per S3 behavior and return `200 OK`. Rejects reads spanning more than `MAX_CHUNKS_PER_GET` chunks with `503 SlowDown`. Streams overlapping chunks and aborts upstream Drive reads if the client disconnects. |
| `HeadObject` | `HEAD /:bucket/:key` | Serves headers, `If-Match`, `If-None-Match`, `response-content-*` overrides, and `Range` status (`206` or `416`) from D1 without calling Drive. |
| `DeleteObject` | `DELETE /:bucket/:key` | Deletes the object row and `object_parts` rows, marking unreferenced blobs with a 10-minute `gc_after`. |
| `DeleteObjects` | `POST /:bucket?delete` | Parses `<Delete>` XML for up to `1000` keys and deletes them in chunked D1 batches. Supports `<Quiet>true</Quiet>`. |
| `ListObjectsV2` | `GET /:bucket?list-type=2` | Supports `prefix`, `delimiter`, `max-keys` (clamped to `0..1000`, default `1000`), `start-after`, and `continuation-token`. |
| `ListObjects` | `GET /:bucket` | S3 v1 fallback supporting `prefix`, `delimiter`, `max-keys` (clamped to `0..1000`), and `marker`. |

### Multipart operations

Handlers live in [multipart.ts](../src/s3/multipart.ts). Minimum non-final part size is `MIN_MULTIPART_PART_BYTES = 5 MiB` (`5 * 1024 * 1024` bytes), and multipart uploads expire after 24 hours (`expires_at = created_at + 86_400_000`).

| Operation | HTTP request | Implementation notes |
| :--- | :--- | :--- |
| `CreateMultipartUpload` | `POST /:bucket/:key?uploads` | Inserts an `'open'` upload row with object headers and returns `<UploadId>`. |
| `ListMultipartUploads` | `GET /:bucket?uploads` | Lists `'open'` uploads with `prefix`, `key-marker`, `upload-id-marker`, and `max-uploads` (clamped to `1..1000`). |
| `UploadPart` | `PUT /:bucket/:key?partNumber=N&uploadId=ID` | Requires `partNumber` in `1..10000` and upload state `'open'`. Uploads even 0-byte parts to Drive so `multipart_parts.blob_id` foreign keys remain valid. Overwriting a part marks the previous part blob with a 1-minute `gc_after`. |
| `ListParts` | `GET /:bucket/:key?uploadId=ID` | Lists uploaded parts for an `'open'` upload with `part-number-marker` and `max-parts` (clamped to `1..1000`). |
| `CompleteMultipartUpload` | `POST /:bucket/:key?uploadId=ID` | Verifies ascending `PartNumber` order (`400 InvalidPartOrder`), matching `(PartNumber, ETag)` (`400 InvalidPart`), and non-final part size `>= 5 MiB` (`400 EntityTooSmall`). Acquires `'completing'` lock (`409 OperationAborted` if busy), computes `<md5(concat(part_md5_bytes))>-<partCount>` ETag, commits `objects` and `object_parts`, sets 10-minute `gc_after` on replaced object blobs and 1-minute `gc_after` on unselected part blobs, and deletes the upload row. |
| `AbortMultipartUpload` | `DELETE /:bucket/:key?uploadId=ID` | Returns `409 OperationAborted` if state is `'completing'`. Otherwise, sets 1-minute `gc_after` on uploaded part blobs and deletes the upload row. |

## Unsupported features

The following S3 and storage features are not implemented:

- Virtual-hosted-style bucket subdomains (`<bucket>.s3.example.com`)
- `UploadPartCopy` (`PUT /:bucket/:key?uploadId=...` with `x-amz-copy-source` returns `501 NotImplemented`)
- Object versioning history (`?versions`), object lock, ACLs, IAM policies, KMS server-side encryption, and XML lifecycle rules
- Multi-account Google Drive striping or erasure coding
