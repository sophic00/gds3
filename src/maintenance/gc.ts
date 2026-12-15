import { Catalog } from "../db/catalog.js";
import { DriveClient } from "../drive/client.js";

const GC_BATCH_SIZE = 25;
const ORPHAN_SWEEP_DELETE_CAP = 15;
const ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000;

export interface GcRunSummary {
  expiredMultiparts: number;
  deletedBlobs: number;
  failedDeletes: number;
}

export interface OrphanSweepSummary {
  scanned: number;
  deleted: number;
}

export async function runGc(
  db: D1Database,
  drive: DriveClient,
  nowMs = Date.now(),
): Promise<GcRunSummary> {
  const catalog = new Catalog(db);

  const expiredMultiparts = await catalog.expireStaleMultipartUploads(nowMs, 50);
  await catalog.clearGcOnReferencedBlobs();

  const pending = await catalog.getPendingGcBlobs(nowMs, GC_BATCH_SIZE);
  let deletedBlobs = 0;
  let failedDeletes = 0;

  for (const blob of pending) {
    try {
      await drive.deleteFile(blob.drive_file_id);
      const removed = await catalog.deleteBlobIfUnreferenced(blob.id);
      if (removed) {
        deletedBlobs += 1;
      }
    } catch {
      failedDeletes += 1;
    }
  }

  await catalog.setSystemMeta("last_gc_at", String(nowMs), nowMs);
  await catalog.setSystemMeta("last_gc_deleted", String(deletedBlobs), nowMs);

  return { expiredMultiparts, deletedBlobs, failedDeletes };
}

export async function runOrphanSweep(
  db: D1Database,
  drive: DriveClient,
  rootFolderId: string,
  nowMs = Date.now(),
): Promise<OrphanSweepSummary> {
  const catalog = new Catalog(db);
  const cutoffIso = new Date(nowMs - ORPHAN_MIN_AGE_MS).toISOString();
  const q = `'${rootFolderId}' in parents and appProperties has { key='gds3_blob' } and trashed = false and createdTime < '${cutoffIso}'`;

  const listed = await drive.listFiles(q, 100);
  let deleted = 0;

  if (listed.files.length > 0) {
    const missingIds = await catalog.findMissingDriveFileIds(
      listed.files.map((f) => f.id),
    );

    for (const fileId of missingIds) {
      if (deleted >= ORPHAN_SWEEP_DELETE_CAP) {
        break;
      }
      try {
        await drive.deleteFile(fileId);
        deleted += 1;
      } catch {
        // Leave for next run.
      }
    }
  }

  await catalog.setSystemMeta("last_orphan_sweep_at", String(nowMs), nowMs);
  await catalog.setSystemMeta("last_orphan_deleted", String(deleted), nowMs);

  return { scanned: listed.files.length, deleted };
}
