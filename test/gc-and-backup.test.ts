import {
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ndjsonToRestoreSql } from "../scripts/restore-from-backup.js";
import { OBJECT_GC_GRACE_MS } from "../src/db/catalog.js";
import { clearTokenCacheForTests } from "../src/drive/token.js";
import worker from "../src/index.js";
import { resetDatabase, type TestEnvBindings } from "./helpers/db.js";
import { FakeDriveServer } from "./helpers/fake-drive.js";
import { createWorkerS3Client } from "./helpers/s3-client.js";

const testEnv = env as unknown as TestEnvBindings;

async function triggerCron(cron: string, scheduledTime: number): Promise<void> {
  const controller = createScheduledController({ cron, scheduledTime });
  const ctx = createExecutionContext();
  await worker.scheduled(controller, testEnv, ctx);
  await waitOnExecutionContext(ctx);
}

async function gunzipBytes(bytes: Uint8Array): Promise<string> {
  const ds = new DecompressionStream("gzip");
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return await new Response(stream).text();
}

describe("Phase 4: GC, Orphan Sweep, Catalog Backup, Integrity Scrub, and Restore", () => {
  let driveServer: FakeDriveServer;
  let restoreFetch: () => void;
  let s3: ReturnType<typeof createWorkerS3Client>;

  beforeEach(async () => {
    clearTokenCacheForTests();
    await resetDatabase(testEnv);
    driveServer = new FakeDriveServer("root-folder-1");
    restoreFetch = driveServer.installGlobalFetchMock();
    s3 = createWorkerS3Client();
    await s3.send(new CreateBucketCommand({ Bucket: "vault" }));
  });

  afterEach(() => {
    restoreFetch();
  });

  it("respects 10-minute grace window and protects CopyObject shared blobs", async () => {
    const data = new TextEncoder().encode("important shared photo bytes");
    await s3.send(
      new PutObjectCommand({ Bucket: "vault", Key: "orig.jpg", Body: data }),
    );
    await s3.send(
      new CopyObjectCommand({
        Bucket: "vault",
        Key: "copy.jpg",
        CopySource: "vault/orig.jpg",
      }),
    );

    const driveBlobCount = () =>
      [...driveServer.files.values()].filter((f) => "gds3_blob" in f.appProperties).length;
    expect(driveBlobCount()).toBe(1);

    // Delete original -> blob gets gc_after, but copy.jpg still references it!
    await s3.send(new DeleteObjectCommand({ Bucket: "vault", Key: "orig.jpg" }));

    const futureAfterGrace = Date.now() + OBJECT_GC_GRACE_MS + 10_000;
    await triggerCron("*/15 * * * *", futureAfterGrace);
    // Shared blob must still exist in Drive & D1
    expect(driveBlobCount()).toBe(1);

    // Delete the copy too, then run GC *before* grace window expires -> still alive
    await s3.send(new DeleteObjectCommand({ Bucket: "vault", Key: "copy.jpg" }));
    const beforeGrace = Date.now() + 10_000;
    await triggerCron("*/15 * * * *", beforeGrace);
    expect(driveBlobCount()).toBe(1);

    // Run GC *after* grace window expires -> deleted from Drive & D1
    await triggerCron("*/15 * * * *", Date.now() + OBJECT_GC_GRACE_MS + 60_000);
    expect(driveBlobCount()).toBe(0);
    const remainingBlobs = await testEnv.DB.prepare("SELECT COUNT(*) AS cnt FROM blobs").first<{
      cnt: number;
    }>();
    expect(remainingBlobs?.cnt).toBe(0);
  });

  it("expires stale multipart uploads and sweeps >24h untracked Drive orphans", async () => {
    const createRes = await s3.send(
      new CreateMultipartUploadCommand({ Bucket: "vault", Key: "stale.bin" }),
    );
    await s3.send(
      new UploadPartCommand({
        Bucket: "vault",
        Key: "stale.bin",
        UploadId: createRes.UploadId!,
        PartNumber: 1,
        Body: new Uint8Array([1, 2, 3, 4]),
      }),
    );

    // Inject an old untracked orphan (>24h ago) and a fresh untracked file (<24h ago)
    const now = Date.now();
    driveServer.files.set("orphan-old", {
      id: "orphan-old",
      name: "blob_orphan_old",
      mimeType: "application/octet-stream",
      parents: ["root-folder-1"],
      appProperties: { gds3_blob: "orphan-old" },
      content: new Uint8Array([9]),
      md5Checksum: "a",
      sha256Checksum: "b",
      trashed: false,
      createdTime: new Date(now - 30 * 3600 * 1000).toISOString(),
    });
    driveServer.files.set("orphan-fresh", {
      id: "orphan-fresh",
      name: "blob_orphan_fresh",
      mimeType: "application/octet-stream",
      parents: ["root-folder-1"],
      appProperties: { gds3_blob: "orphan-fresh" },
      content: new Uint8Array([9]),
      md5Checksum: "a",
      sha256Checksum: "b",
      trashed: false,
      createdTime: new Date(now - 2 * 3600 * 1000).toISOString(),
    });

    // Run 15-min GC after 25 hours -> expires multipart upload and deletes its part blob
    const after25h = now + 25 * 3600 * 1000;
    await triggerCron("*/15 * * * *", after25h);

    const openUploads = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM multipart_uploads",
    ).first<{ cnt: number }>();
    expect(openUploads?.cnt).toBe(0);

    // Run daily cron -> sweeps orphan-old, preserves orphan-fresh
    await triggerCron("0 3 * * *", now);
    expect(driveServer.files.has("orphan-old")).toBe(false);
    expect(driveServer.files.has("orphan-fresh")).toBe(true);
  });

  it("exports daily catalog backup, prunes >14-day snapshots, detects scrub issues, and round-trips restore SQL", async () => {
    await s3.send(
      new PutObjectCommand({
        Bucket: "vault",
        Key: "docs/it's-a-test.txt",
        Body: new TextEncoder().encode("backup restore payload"),
        ContentType: "text/plain",
      }),
    );

    const now = Date.UTC(2026, 6, 20, 3, 0, 0);
    // Pre-create _catalog folder with one 20-day-old snapshot to verify pruning
    driveServer.files.set("cat-dir", {
      id: "cat-dir",
      name: "_catalog",
      mimeType: "application/vnd.google-apps.folder",
      parents: ["root-folder-1"],
      appProperties: {},
      content: new Uint8Array(0),
      md5Checksum: "",
      sha256Checksum: "",
      trashed: false,
      createdTime: new Date(now - 30 * 86400_000).toISOString(),
    });
    driveServer.files.set("old-snap", {
      id: "old-snap",
      name: "catalog-2026-06-25.ndjson.gz",
      mimeType: "application/gzip",
      parents: ["cat-dir"],
      appProperties: { gds3_catalog: "2026-06-25" },
      content: new Uint8Array([1, 2]),
      md5Checksum: "a",
      sha256Checksum: "b",
      trashed: false,
      createdTime: new Date(now - 25 * 86400_000).toISOString(),
    });

    await triggerCron("0 3 * * *", now);

    // Old snapshot pruned, new snapshot created
    expect(driveServer.files.has("old-snap")).toBe(false);
    const backupFile = [...driveServer.files.values()].find(
      (f) => f.name === "catalog-2026-07-20.ndjson.gz",
    );
    expect(backupFile).toBeTruthy();

    // Scrub status healthy
    const scrubRow = await testEnv.DB.prepare(
      "SELECT value FROM system_meta WHERE key = 'last_scrub_status'",
    ).first<{ value: string }>();
    const scrubStatus = JSON.parse(scrubRow!.value) as {
      checked: number;
      ok: number;
      issues: unknown[];
    };
    expect(scrubStatus.checked).toBe(1);
    expect(scrubStatus.ok).toBe(1);
    expect(scrubStatus.issues).toEqual([]);

    // Restore round-trip: decompress backup, generate SQL, wipe D1, execute SQL
    const ndjson = await gunzipBytes(backupFile!.content);
    const restoreSql = ndjsonToRestoreSql(ndjson);

    await resetDatabase(testEnv);
    const stmts = restoreSql
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => testEnv.DB.prepare(s));
    await testEnv.DB.batch(stmts);

    const restoredObj = await testEnv.DB.prepare(
      "SELECT bucket, key, size FROM objects WHERE bucket = 'vault' AND key = ?",
    )
      .bind("docs/it's-a-test.txt")
      .first<{ bucket: string; key: string; size: number }>();
    expect(restoredObj).toEqual({
      bucket: "vault",
      key: "docs/it's-a-test.txt",
      size: 22,
    });

    // Simulate missing Drive file and verify scrubber catches it
    for (const f of [...driveServer.files.values()]) {
      if ("gds3_blob" in f.appProperties) {
        driveServer.files.delete(f.id);
      }
    }
    await triggerCron("0 3 * * *", now + 86400_000);
    const badScrubRow = await testEnv.DB.prepare(
      "SELECT value FROM system_meta WHERE key = 'last_scrub_status'",
    ).first<{ value: string }>();
    const badScrub = JSON.parse(badScrubRow!.value) as {
      checked: number;
      ok: number;
      issues: Array<{ reason: string }>;
    };
    expect(badScrub.ok).toBe(0);
    expect(badScrub.issues[0]?.reason).toBe("missing");
  });
});
