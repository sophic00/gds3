# Configuration reference

Worker bindings, environment variables, secrets, Cron triggers, and development scripts are defined in [wrangler.jsonc](../wrangler.jsonc), [env.ts](../src/env.ts), [package.json](../package.json), and [vitest.config.ts](../vitest.config.ts).

## Worker configuration (`wrangler.jsonc`)

[wrangler.jsonc](../wrangler.jsonc) configures the Cloudflare Worker deployment:

- **Entrypoint and name:** `name` is `"gds3"`, `main` is `"src/index.ts"`, and `compatibility_date` is `"2026-09-01"`.
- **D1 database binding:** Binds `DB` to D1 database `"gds3"` with `migrations_dir` set to `"migrations"`.
- **Cron triggers:** Registers `*/15 * * * *` and `0 3 * * *`.
- **Default variables:** Sets `MAX_CHUNKS_PER_GET` to `"45"` and `S3_REGION` to `"us-east-1"`.

## Bindings, secrets, and variables

`parseConfig` in [env.ts](../src/env.ts) validates every runtime value on each Worker request and scheduled invocation:

| Name | Kind | Required | Default | Validation rule |
| :--- | :--- | :--- | :--- | :--- |
| `DB` | D1 binding | Yes | None | Must point to D1 database with applied migrations |
| `GDRIVE_CLIENT_ID` | Secret | Yes | None | Non-empty Google Cloud OAuth2 client ID |
| `GDRIVE_CLIENT_SECRET` | Secret | Yes | None | Non-empty Google Cloud OAuth2 client secret |
| `GDRIVE_REFRESH_TOKEN` | Secret | Yes | None | Non-empty OAuth2 refresh token with `https://www.googleapis.com/auth/drive` scope |
| `GDRIVE_ROOT_FOLDER_ID` | Secret or Var | Yes | None | Non-empty Google Drive folder ID for blobs and `_catalog` |
| `S3_ACCESS_KEYS` | Secret | Yes | None | JSON object mapping non-empty `accessKeyId` strings to non-empty `secretAccessKey` strings, with at least one entry |
| `UI_SESSION_SECRET` | Secret | Yes | None | Non-empty HMAC key used to sign `gds3_session` cookies |
| `UI_PASSWORD_HASH` | Secret | No | `null` | 64-character lowercase hex SHA-256 digest of the Web UI password (normalized to lowercase) |
| `MAX_CHUNKS_PER_GET` | Var | No | `"45"` | Positive integer controlling the max overlapping parts allowed in one `GET` |
| `S3_REGION` | Var | No | `"us-east-1"` | Region returned in `HeadBucket`, `GetBucketLocation`, and UI-signed URLs |
| `GDRIVE_API_BASE` | Var | No | `"https://www.googleapis.com"` | Drive API origin (trailing slash stripped) |
| `GDRIVE_TOKEN_URL` | Var | No | `"https://oauth2.googleapis.com/token"` | Google OAuth2 token endpoint URL |

## NPM scripts

[package.json](../package.json) defines these scripts:

| Script | Command | Purpose |
| :--- | :--- | :--- |
| `npm run dev` | `wrangler dev` | Start local Cloudflare Worker dev server |
| `npm run deploy` | `wrangler deploy` | Deploy Worker to Cloudflare |
| `npm run typecheck` | `tsc --noEmit` | Run strict TypeScript type checking |
| `npm test` | `vitest run` | Run the Workers runtime test suite |
| `npm run db:migrate:local` | `wrangler d1 migrations apply gds3 --local` | Apply D1 migrations to the local Wrangler database |

## Local test and mock server settings

### Vitest Workers runtime (`vitest.config.ts`)

[vitest.config.ts](../vitest.config.ts) runs `@cloudflare/vitest-plugin` against `wrangler.jsonc` with local Miniflare bindings (`TEST_MIGRATIONS`, test Drive credentials, `testaccess` and `altaccess` S3 keys, `UI_SESSION_SECRET`, and `UI_PASSWORD_HASH` matching `"admin-pass"`). It also registers a Vite `load` hook (`aws-sdk-pure-js-xml-parser`) so `@aws-sdk/xml-builder` uses its pure-JS XML parser inside the Workers runtime.

### Local mock Drive server (`scripts/mock-drive-server.ts`)

[mock-drive-server.ts](../scripts/mock-drive-server.ts) provides an in-memory HTTP implementation of Google OAuth `/token` and Drive v3 upload, `Range` download, metadata, folder creation, listing, and delete endpoints:

| Environment variable | Default | Purpose |
| :--- | :--- | :--- |
| `MOCK_DRIVE_PORT` or `PORT` | `9095` | TCP port bound on `127.0.0.1` |
| `GDRIVE_ROOT_FOLDER_ID` | `root-folder-1` | Root folder ID seeded in the mock store |
