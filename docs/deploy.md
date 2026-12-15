# Deploy to Cloudflare

Follow these steps to provision Cloudflare D1, configure Google Drive OAuth secrets, and deploy `gds3`.

## Prerequisites

Prepare these accounts and credentials before deploying:

- A Cloudflare account authenticated locally with `npx wrangler login`.
- A dedicated Google Drive folder ID (`GDRIVE_ROOT_FOLDER_ID`) where `gds3` stores blobs and the `_catalog` backup folder.
- A Google Cloud project with the Google Drive API enabled, an OAuth client ID and secret, and a refresh token granted the `https://www.googleapis.com/auth/drive` scope.

Publish your Google Cloud OAuth consent screen to **Production** (or use a Google Workspace **Internal** app). Leaving a personal OAuth app in **Testing** mode causes Google to expire `GDRIVE_REFRESH_TOKEN` every 7 days.

## Provision and deploy

Run these steps from the repository root:

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create the Cloudflare D1 database:

   ```bash
   npx wrangler d1 create gds3
   ```

3. Replace the placeholder `database_id` (`00000000-0000-0000-0000-000000000000`) inside [wrangler.jsonc](../wrangler.jsonc) with the ID returned by Wrangler.

4. Apply [0001_init.sql](../migrations/0001_init.sql) to the remote D1 database:

   ```bash
   npx wrangler d1 migrations apply gds3 --remote
   ```

5. Review `vars` in [wrangler.jsonc](../wrangler.jsonc) (`MAX_CHUNKS_PER_GET` defaults to `"45"`, and `S3_REGION` defaults to `"us-east-1"`).

6. Upload the required Worker secrets:

   ```bash
   npx wrangler secret put GDRIVE_CLIENT_ID
   npx wrangler secret put GDRIVE_CLIENT_SECRET
   npx wrangler secret put GDRIVE_REFRESH_TOKEN
   npx wrangler secret put GDRIVE_ROOT_FOLDER_ID
   npx wrangler secret put S3_ACCESS_KEYS
   npx wrangler secret put UI_SESSION_SECRET
   ```

   Format `S3_ACCESS_KEYS` as a JSON object mapping access key IDs to secret keys, for example `{"mykey":"mysecret"}`. Generate `UI_SESSION_SECRET` with `openssl rand -hex 32`.

7. Optionally configure a Web UI admin password by generating a 64-character lowercase hex SHA-256 digest and uploading `UI_PASSWORD_HASH`:

   ```bash
   node -e "console.log(require('node:crypto').createHash('sha256').update(process.argv[1]).digest('hex'))" 'your-password'
   npx wrangler secret put UI_PASSWORD_HASH
   ```

   If you omit `UI_PASSWORD_HASH`, sign in to `/_ui` using any access key pair from `S3_ACCESS_KEYS`.

8. Deploy the Worker and its two Cron triggers (`*/15 * * * *` and `0 3 * * *`):

   ```bash
   npm run deploy
   ```

## Verify the deployment

Run these checks after `npm run deploy` finishes:

1. Open your Worker URL in a browser and confirm `GET /` redirects to `/_ui`.
2. Sign in to `/_ui` and confirm the top status strip loads without errors.
3. Configure your S3 client chunk settings as described in [operations.md](operations.md) before uploading large files.
