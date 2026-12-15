import { Catalog } from "../db/catalog.js";
import { DriveClient } from "../drive/client.js";
import { md5Hex, sha256Hex } from "../util/crypto.js";

const BACKUP_FOLDER_NAME = "_catalog";
const RETENTION_DAYS = 14;
const PAGE_SIZE = 500;
const BACKUP_NAME_RE = /^catalog-(\d{4}-\d{2}-\d{2})\.ndjson\.gz$/;

export interface BackupRunSummary {
  fileName: string;
  driveFileId: string;
  compressedBytes: number;
  rowCount: number;
  prunedCount: number;
}

function formatDateYmd(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

async function gzipText(text: string): Promise<Uint8Array> {
  const input = new Blob([text]).stream();
  const compressed = input.pipeThrough(new CompressionStream("gzip"));
  const buf = await new Response(compressed).arrayBuffer();
  return new Uint8Array(buf);
}

async function exportTableNdjson(
  db: D1Database,
  tableName: string,
  orderBy: string,
  lines: string[],
): Promise<number> {
  let offset = 0;
  let count = 0;
  while (true) {
    const res = await db
      .prepare(`SELECT * FROM ${tableName} ORDER BY ${orderBy} LIMIT ?1 OFFSET ?2`)
      .bind(PAGE_SIZE, offset)
      .all<Record<string, unknown>>();
    for (const row of res.results) {
      lines.push(JSON.stringify({ table: tableName, row }));
      count += 1;
    }
    if (res.results.length < PAGE_SIZE) {
      break;
    }
    offset += PAGE_SIZE;
  }
  return count;
}

export async function runCatalogBackup(
  db: D1Database,
  drive: DriveClient,
  nowMs = Date.now(),
): Promise<BackupRunSummary> {
  const catalog = new Catalog(db);

  let folderId = await catalog.getSystemMeta("catalog_folder_id");
  if (folderId) {
    const folderMeta = await drive.getFileMetadata(folderId).catch(() => null);
    if (!folderMeta || folderMeta.trashed) {
      folderId = null;
    }
  }
  if (!folderId) {
    folderId = await drive.ensureFolder(BACKUP_FOLDER_NAME);
    await catalog.setSystemMeta("catalog_folder_id", folderId, nowMs);
  }

  const lines: string[] = [];
  let rowCount = 0;
  rowCount += await exportTableNdjson(db, "buckets", "name ASC", lines);
  rowCount += await exportTableNdjson(db, "blobs", "id ASC", lines);
  rowCount += await exportTableNdjson(db, "objects", "bucket ASC, key ASC", lines);
  rowCount += await exportTableNdjson(
    db,
    "object_parts",
    "version_id ASC, part_number ASC",
    lines,
  );

  const ndjson = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  const gzBytes = await gzipText(ndjson);
  const expectedMd5 = md5Hex(gzBytes);
  const expectedSha256 = await sha256Hex(gzBytes);

  const today = formatDateYmd(nowMs);
  const fileName = `catalog-${today}.ndjson.gz`;

  // List existing backups before uploading so we can replace same-day snapshots and prune >14d.
  const existing = await drive.listFiles(
    `'${folderId}' in parents and trashed = false`,
    100,
  );

  const uploaded = await drive.uploadBlob({
    blobId: `catalog-${today}`,
    body: gzBytes,
    contentLength: gzBytes.byteLength,
    parentFolderId: folderId,
    name: fileName,
    mimeType: "application/gzip",
    appProperties: { gds3_catalog: today },
  });

  if (
    uploaded.size !== gzBytes.byteLength ||
    uploaded.md5Checksum !== expectedMd5 ||
    uploaded.sha256Checksum !== expectedSha256
  ) {
    await drive.deleteFile(uploaded.id).catch(() => {});
    throw new Error("Catalog backup upload checksum verification failed");
  }

  let prunedCount = 0;
  const cutoffMs = nowMs - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const file of existing.files) {
    if (file.id === uploaded.id) continue;
    if (file.name === fileName) {
      await drive.deleteFile(file.id).catch(() => {});
      continue;
    }
    const m = BACKUP_NAME_RE.exec(file.name);
    if (!m) continue;
    const fileDateMs = Date.parse(`${m[1]!}T00:00:00Z`);
    if (Number.isFinite(fileDateMs) && fileDateMs < cutoffMs) {
      await drive.deleteFile(file.id).catch(() => {});
      prunedCount += 1;
    }
  }

  await catalog.setSystemMeta("last_backup_at", String(nowMs), nowMs);
  await catalog.setSystemMeta("last_backup_file", fileName, nowMs);

  return {
    fileName,
    driveFileId: uploaded.id,
    compressedBytes: gzBytes.byteLength,
    rowCount,
    prunedCount,
  };
}
