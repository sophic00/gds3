# Operations guide

Follow these procedures to run `gds3` locally, execute tests, configure S3 clients, and recover data from catalog backups. For production deployment, see [deploy.md](deploy.md).

## Run locally with the mock Drive server

Use [mock-drive-server.ts](../scripts/mock-drive-server.ts) to test `wrangler dev` without touching a live Google Drive account.

1. Apply the D1 migration to your local Wrangler database:

   ```bash
   npm run db:migrate:local
   ```

2. Start the mock Drive server in one terminal:

   ```bash
   npx tsx scripts/mock-drive-server.ts
   ```

3. Create a `.dev.vars` file in the repository root pointing at the local mock server (`.gitignore` already ignores `.dev.vars`):

   ```dotenv
   GDRIVE_CLIENT_ID=local-client-id
   GDRIVE_CLIENT_SECRET=local-client-secret
   GDRIVE_REFRESH_TOKEN=local-refresh-token
   GDRIVE_ROOT_FOLDER_ID=root-folder-1
   GDRIVE_API_BASE=http://127.0.0.1:9095
   GDRIVE_TOKEN_URL=http://127.0.0.1:9095/token
   S3_ACCESS_KEYS={"localaccess":"localsecret123456"}
   UI_SESSION_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
   ```

4. Start the local Worker in a second terminal:

   ```bash
   npm run dev
   ```

## Run tests and type checks

Run TypeScript verification and the Vitest suite before deploying changes. The test suite runs inside `@cloudflare/vitest-plugin` using an in-memory Drive mock ([fake-drive.ts](../test/helpers/fake-drive.ts)) and local D1 migrations:

1. Run TypeScript type checking:

   ```bash
   npm run typecheck
   ```

2. Run the full test suite:

   ```bash
   npm test
   ```

## Configure S3 clients for Cloudflare Free limits

Cloudflare Free rejects single HTTP request bodies larger than 100 MB, and `GetObject` fails with `503 SlowDown` if an un-ranged read spans more than `MAX_CHUNKS_PER_GET` parts (default `45`). Configure clients to upload 64 MB multipart chunks so each single `GET` can stream up to roughly 2.8 GB within the default chunk ceiling:

- **AWS CLI:**

  ```bash
  aws configure set default.s3.multipart_chunksize 64MB
  aws configure set default.s3.multipart_threshold 64MB
  ```

- **`rclone`:**

  ```bash
  rclone copy ./local-dir gds3:my-bucket --s3-chunk-size 64M --s3-upload-cutoff 64M
  ```

## Restore metadata or extract files from backup

If D1 metadata is lost, download the latest `catalog-YYYY-MM-DD.ndjson.gz` snapshot from the `_catalog` folder in Google Drive and use [restore-from-backup.ts](../scripts/restore-from-backup.ts).

### Rebuild a D1 database

Follow these steps to restore catalog tables into D1:

1. Generate SQL statements from the compressed catalog snapshot:

   ```bash
   npx tsx scripts/restore-from-backup.ts --mode sql --input catalog-2026-12-15.ndjson.gz --output restore.sql
   ```

2. Apply the schema migration to the fresh D1 database, then execute `restore.sql`:

   ```bash
   npx wrangler d1 execute gds3 --remote --file=restore.sql
   ```

### Extract objects directly from Google Drive

Extract mode requires `GDRIVE_CLIENT_ID`, `GDRIVE_CLIENT_SECRET`, and `GDRIVE_REFRESH_TOKEN` in your environment. You can pass `--bucket` and `--key` to extract one object instead of the full archive:

```bash
npx tsx scripts/restore-from-backup.ts --mode extract --input catalog-2026-12-15.ndjson.gz --out ./restored --bucket my-bucket --key path/to/file.m4b
```
