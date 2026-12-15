import { applyD1Migrations, type D1Migration } from "cloudflare:test";

export interface TestEnvBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
  GDRIVE_CLIENT_ID: string;
  GDRIVE_CLIENT_SECRET: string;
  GDRIVE_REFRESH_TOKEN: string;
  GDRIVE_ROOT_FOLDER_ID: string;
  S3_ACCESS_KEYS: string;
  UI_SESSION_SECRET: string;
  UI_PASSWORD_HASH: string;
  MAX_CHUNKS_PER_GET: string;
  S3_REGION: string;
}

export async function resetDatabase(env: TestEnvBindings): Promise<void> {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM multipart_parts"),
    env.DB.prepare("DELETE FROM multipart_uploads"),
    env.DB.prepare("DELETE FROM object_parts"),
    env.DB.prepare("DELETE FROM objects"),
    env.DB.prepare("DELETE FROM blobs"),
    env.DB.prepare("DELETE FROM buckets"),
    env.DB.prepare("DELETE FROM system_meta"),
  ]);
}
