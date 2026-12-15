import { Catalog } from "../db/catalog.js";
import { DriveClient } from "../drive/client.js";

const SCRUB_SAMPLE_LIMIT = 15;

export interface ScrubIssue {
  blobId: string;
  driveFileId: string;
  reason: "missing" | "trashed" | "size_mismatch" | "sha256_mismatch" | "error";
  detail?: string;
}

export interface ScrubRunSummary {
  checked: number;
  ok: number;
  issues: ScrubIssue[];
}

export async function runIntegrityScrub(
  db: D1Database,
  drive: DriveClient,
  nowMs = Date.now(),
): Promise<ScrubRunSummary> {
  const catalog = new Catalog(db);
  const sample = await catalog.sampleActiveBlobs(SCRUB_SAMPLE_LIMIT);

  let ok = 0;
  const issues: ScrubIssue[] = [];

  for (const blob of sample) {
    try {
      const meta = await drive.getFileMetadata(blob.drive_file_id);
      if (!meta) {
        issues.push({
          blobId: blob.id,
          driveFileId: blob.drive_file_id,
          reason: "missing",
        });
        continue;
      }
      if (meta.trashed) {
        issues.push({
          blobId: blob.id,
          driveFileId: blob.drive_file_id,
          reason: "trashed",
        });
        continue;
      }
      if (meta.size !== blob.size) {
        issues.push({
          blobId: blob.id,
          driveFileId: blob.drive_file_id,
          reason: "size_mismatch",
          detail: `expected ${blob.size}, got ${meta.size}`,
        });
        continue;
      }
      if (meta.sha256Checksum !== blob.sha256) {
        issues.push({
          blobId: blob.id,
          driveFileId: blob.drive_file_id,
          reason: "sha256_mismatch",
          detail: `expected ${blob.sha256}, got ${meta.sha256Checksum}`,
        });
        continue;
      }
      ok += 1;
    } catch (err) {
      issues.push({
        blobId: blob.id,
        driveFileId: blob.drive_file_id,
        reason: "error",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const summary: ScrubRunSummary = {
    checked: sample.length,
    ok,
    issues,
  };

  await catalog.setSystemMeta("last_scrub_status", JSON.stringify(summary), nowMs);
  await catalog.setSystemMeta("last_scrub_at", String(nowMs), nowMs);

  return summary;
}
