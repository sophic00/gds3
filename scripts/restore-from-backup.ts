interface BackupRecord {
  table: "buckets" | "blobs" | "objects" | "object_parts";
  row: Record<string, unknown>;
}

function sqlVal(v: unknown): string {
  if (v === null || v === undefined) {
    return "NULL";
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) {
      throw new Error(`Invalid numeric value in backup: ${v}`);
    }
    return String(v);
  }
  if (typeof v === "boolean") {
    return v ? "1" : "0";
  }
  const str = String(v);
  return `'${str.replace(/'/g, "''")}'`;
}

export function ndjsonToRestoreSql(ndjson: string): string {
  const buckets: Array<Record<string, unknown>> = [];
  const blobs: Array<Record<string, unknown>> = [];
  const objects: Array<Record<string, unknown>> = [];
  const objectParts: Array<Record<string, unknown>> = [];

  for (const rawLine of ndjson.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const rec = JSON.parse(line) as BackupRecord;
    switch (rec.table) {
      case "buckets":
        buckets.push(rec.row);
        break;
      case "blobs":
        blobs.push(rec.row);
        break;
      case "objects":
        objects.push(rec.row);
        break;
      case "object_parts":
        objectParts.push(rec.row);
        break;
    }
  }

  const stmts: string[] = [];

  for (const r of buckets) {
    stmts.push(
      `INSERT OR REPLACE INTO buckets (name, created_at) VALUES (${sqlVal(r.name)}, ${sqlVal(r.created_at)});`,
    );
  }

  for (const r of blobs) {
    stmts.push(
      `INSERT OR REPLACE INTO blobs (id, drive_file_id, size, md5, sha256, created_at, gc_after) VALUES (${sqlVal(r.id)}, ${sqlVal(r.drive_file_id)}, ${sqlVal(r.size)}, ${sqlVal(r.md5)}, ${sqlVal(r.sha256)}, ${sqlVal(r.created_at)}, ${sqlVal(r.gc_after)});`,
    );
  }

  for (const r of objects) {
    stmts.push(
      `INSERT OR REPLACE INTO objects (bucket, key, version_id, size, etag, content_type, content_encoding, content_disposition, cache_control, user_metadata, is_multipart, part_count, created_at) VALUES (${sqlVal(r.bucket)}, ${sqlVal(r.key)}, ${sqlVal(r.version_id)}, ${sqlVal(r.size)}, ${sqlVal(r.etag)}, ${sqlVal(r.content_type)}, ${sqlVal(r.content_encoding)}, ${sqlVal(r.content_disposition)}, ${sqlVal(r.cache_control)}, ${sqlVal(r.user_metadata)}, ${sqlVal(r.is_multipart)}, ${sqlVal(r.part_count)}, ${sqlVal(r.created_at)});`,
    );
  }

  for (const r of objectParts) {
    stmts.push(
      `INSERT OR REPLACE INTO object_parts (version_id, part_number, blob_id, byte_offset, byte_length) VALUES (${sqlVal(r.version_id)}, ${sqlVal(r.part_number)}, ${sqlVal(r.blob_id)}, ${sqlVal(r.byte_offset)}, ${sqlVal(r.byte_length)});`,
    );
  }

  return stmts.join("\n") + (stmts.length > 0 ? "\n" : "");
}

function parseCliArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1];
      if (val && !val.startsWith("--")) {
        args[key] = val;
        i += 1;
      } else {
        args[key] = "true";
      }
    }
  }
  return args;
}

async function readNdjsonGz(inputPath: string): Promise<string> {
  const fs = await import("node:fs/promises");
  const zlib = await import("node:zlib");
  const gz = await fs.readFile(inputPath);
  const raw = zlib.gunzipSync(gz);
  return raw.toString("utf8");
}

async function fetchDriveAccessToken(): Promise<string> {
  const clientId = process.env.GDRIVE_CLIENT_ID;
  const clientSecret = process.env.GDRIVE_CLIENT_SECRET;
  const refreshToken = process.env.GDRIVE_REFRESH_TOKEN;
  const tokenUrl = process.env.GDRIVE_TOKEN_URL || "https://oauth2.googleapis.com/token";
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      "Extract mode requires GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET, and GDRIVE_REFRESH_TOKEN env vars",
    );
  }
  const resp = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }).toString(),
  });
  if (!resp.ok) {
    throw new Error(`OAuth token exchange failed (${resp.status})`);
  }
  const json = (await resp.json()) as { access_token: string };
  return json.access_token;
}

async function runCli(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const mode = args.mode;
  const input = args.input;
  if (!mode || !input) {
    console.error(
      "Usage:\n" +
        "  tsx scripts/restore-from-backup.ts --mode sql --input <catalog.ndjson.gz> --output <restore.sql>\n" +
        "  tsx scripts/restore-from-backup.ts --mode extract --input <catalog.ndjson.gz> --out <dir> [--bucket <b>] [--key <k>]",
    );
    process.exit(1);
  }

  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const crypto = await import("node:crypto");
  const ndjson = await readNdjsonGz(input);

  if (mode === "sql") {
    const outPath = args.output;
    if (!outPath) {
      throw new Error("--output <path> is required for --mode sql");
    }
    const sql = ndjsonToRestoreSql(ndjson);
    await fs.writeFile(outPath, sql, "utf8");
    console.log(`Wrote restore SQL to ${outPath}`);
    return;
  }

  if (mode === "extract") {
    const outDir = args.out;
    if (!outDir) {
      throw new Error("--out <dir> is required for --mode extract");
    }
    const filterBucket = args.bucket;
    const filterKey = args.key;

    const blobs = new Map<string, { drive_file_id: string; sha256: string }>();
    const objects: Array<{ bucket: string; key: string; version_id: string; size: number }> = [];
    const partsByVersion = new Map<
      string,
      Array<{ part_number: number; blob_id: string; byte_length: number }>
    >();

    for (const rawLine of ndjson.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const rec = JSON.parse(line) as BackupRecord;
      if (rec.table === "blobs") {
        blobs.set(String(rec.row.id), {
          drive_file_id: String(rec.row.drive_file_id),
          sha256: String(rec.row.sha256),
        });
      } else if (rec.table === "objects") {
        objects.push({
          bucket: String(rec.row.bucket),
          key: String(rec.row.key),
          version_id: String(rec.row.version_id),
          size: Number(rec.row.size),
        });
      } else if (rec.table === "object_parts") {
        const vid = String(rec.row.version_id);
        const list = partsByVersion.get(vid) ?? [];
        list.push({
          part_number: Number(rec.row.part_number),
          blob_id: String(rec.row.blob_id),
          byte_length: Number(rec.row.byte_length),
        });
        partsByVersion.set(vid, list);
      }
    }

    const token = await fetchDriveAccessToken();
    const apiBase = (process.env.GDRIVE_API_BASE || "https://www.googleapis.com").replace(/\/$/, "");

    for (const obj of objects) {
      if (filterBucket && obj.bucket !== filterBucket) continue;
      if (filterKey && obj.key !== filterKey) continue;

      const destPath = path.resolve(outDir, obj.bucket, obj.key);
      if (!destPath.startsWith(path.resolve(outDir) + path.sep)) {
        throw new Error(`Unsafe key path traversal detected: ${obj.key}`);
      }
      await fs.mkdir(path.dirname(destPath), { recursive: true });

      const parts = (partsByVersion.get(obj.version_id) ?? []).sort(
        (a, b) => a.part_number - b.part_number,
      );
      const fh = await fs.open(destPath, "w");
      try {
        for (const part of parts) {
          const blob = blobs.get(part.blob_id);
          if (!blob) {
            throw new Error(`Missing blob ${part.blob_id} for ${obj.bucket}/${obj.key}`);
          }
          const resp = await fetch(
            `${apiBase}/drive/v3/files/${encodeURIComponent(blob.drive_file_id)}?alt=media&supportsAllDrives=true`,
            { headers: { Authorization: `Bearer ${token}` } },
          );
          if (!resp.ok) {
            throw new Error(`Failed downloading Drive file ${blob.drive_file_id} (${resp.status})`);
          }
          const buf = Buffer.from(await resp.arrayBuffer());
          const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
          if (actualSha !== blob.sha256) {
            throw new Error(
              `SHA-256 mismatch for blob ${part.blob_id}: expected ${blob.sha256}, got ${actualSha}`,
            );
          }
          await fh.write(buf);
        }
      } finally {
        await fh.close();
      }
      console.log(`Extracted ${obj.bucket}/${obj.key} (${obj.size} bytes)`);
    }
    return;
  }

  throw new Error(`Unknown mode: ${mode}`);
}

const isMain =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith("restore-from-backup.ts");

if (isMain) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
