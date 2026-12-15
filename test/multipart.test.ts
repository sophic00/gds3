import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  PutObjectCommand,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearTokenCacheForTests } from "../src/drive/token.js";
import { md5Bytes, md5Hex } from "../src/util/crypto.js";
import { resetDatabase, type TestEnvBindings } from "./helpers/db.js";
import { FakeDriveServer } from "./helpers/fake-drive.js";
import { createWorkerS3Client } from "./helpers/s3-client.js";

const testEnv = env as unknown as TestEnvBindings;
const FIVE_MIB = 5 * 1024 * 1024;

function makePatternBytes(size: number, seed: number): Uint8Array {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    buf[i] = (i + seed) & 0xff;
  }
  return buf;
}

describe("Phase 3: Multipart Uploads & Cross-Chunk Range Reads", () => {
  let driveServer: FakeDriveServer;
  let restoreFetch: () => void;
  let s3: ReturnType<typeof createWorkerS3Client>;

  beforeEach(async () => {
    clearTokenCacheForTests();
    await resetDatabase(testEnv);
    driveServer = new FakeDriveServer("root-folder-1");
    restoreFetch = driveServer.installGlobalFetchMock();
    s3 = createWorkerS3Client();
    await s3.send(new CreateBucketCommand({ Bucket: "audiobooks" }));
  });

  afterEach(() => {
    restoreFetch();
  });

  it("uploads parts out of order, computes exact S3 multipart ETag, and streams cross-chunk Ranges", async () => {
    const part1 = makePatternBytes(FIVE_MIB, 1);
    const part2 = makePatternBytes(FIVE_MIB, 2);
    const part3 = makePatternBytes(12345, 3);

    const createRes = await s3.send(
      new CreateMultipartUploadCommand({
        Bucket: "audiobooks",
        Key: "dune/book.m4b",
        ContentType: "audio/mp4",
        Metadata: { author: "frank" },
      }),
    );
    const uploadId = createRes.UploadId!;
    expect(uploadId).toBeTruthy();

    // Upload out of order (3, 1, 2) in parallel
    const [u3, u1, u2] = await Promise.all([
      s3.send(
        new UploadPartCommand({
          Bucket: "audiobooks",
          Key: "dune/book.m4b",
          UploadId: uploadId,
          PartNumber: 3,
          Body: part3,
        }),
      ),
      s3.send(
        new UploadPartCommand({
          Bucket: "audiobooks",
          Key: "dune/book.m4b",
          UploadId: uploadId,
          PartNumber: 1,
          Body: part1,
        }),
      ),
      s3.send(
        new UploadPartCommand({
          Bucket: "audiobooks",
          Key: "dune/book.m4b",
          UploadId: uploadId,
          PartNumber: 2,
          Body: part2,
        }),
      ),
    ]);

    const uploadsList = await s3.send(
      new ListMultipartUploadsCommand({ Bucket: "audiobooks" }),
    );
    expect(uploadsList.Uploads?.map((u) => u.UploadId)).toEqual([uploadId]);

    const partsList = await s3.send(
      new ListPartsCommand({
        Bucket: "audiobooks",
        Key: "dune/book.m4b",
        UploadId: uploadId,
      }),
    );
    expect(partsList.Parts?.map((p) => p.PartNumber)).toEqual([1, 2, 3]);

    const completeRes = await s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: "audiobooks",
        Key: "dune/book.m4b",
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: u1.ETag },
            { PartNumber: 2, ETag: u2.ETag },
            { PartNumber: 3, ETag: u3.ETag },
          ],
        },
      }),
    );

    const concatMd5 = new Uint8Array(48);
    concatMd5.set(md5Bytes(part1), 0);
    concatMd5.set(md5Bytes(part2), 16);
    concatMd5.set(md5Bytes(part3), 32);
    const expectedEtag = `"${md5Hex(concatMd5)}-3"`;
    expect(completeRes.ETag).toBe(expectedEtag);

    const head = await s3.send(
      new HeadObjectCommand({ Bucket: "audiobooks", Key: "dune/book.m4b" }),
    );
    expect(head.ContentLength).toBe(FIVE_MIB * 2 + 12345);
    expect(head.ETag).toBe(expectedEtag);
    expect(head.Metadata?.author).toBe("frank");

    // Cross-chunk range spanning boundary between part 1 and part 2, and part 2 into part 3
    const cross1Start = FIVE_MIB - 256;
    const cross1End = FIVE_MIB + 255;
    const range1 = await s3.send(
      new GetObjectCommand({
        Bucket: "audiobooks",
        Key: "dune/book.m4b",
        Range: `bytes=${cross1Start}-${cross1End}`,
      }),
    );
    const got1 = await range1.Body!.transformToByteArray();
    const expected1 = new Uint8Array(512);
    expected1.set(part1.slice(FIVE_MIB - 256), 0);
    expected1.set(part2.slice(0, 256), 256);
    expect(got1).toEqual(expected1);

    const cross2Start = FIVE_MIB * 2 - 100;
    const cross2End = FIVE_MIB * 2 + 199;
    const range2 = await s3.send(
      new GetObjectCommand({
        Bucket: "audiobooks",
        Key: "dune/book.m4b",
        Range: `bytes=${cross2Start}-${cross2End}`,
      }),
    );
    const got2 = await range2.Body!.transformToByteArray();
    const expected2 = new Uint8Array(300);
    expected2.set(part2.slice(FIVE_MIB - 100), 0);
    expected2.set(part3.slice(0, 200), 100);
    expect(got2).toEqual(expected2);
  });

  it("supports overwriting a part before completion and marks old part blob for GC", async () => {
    const createRes = await s3.send(
      new CreateMultipartUploadCommand({ Bucket: "audiobooks", Key: "overwrite.bin" }),
    );
    const uploadId = createRes.UploadId!;

    const oldPart1 = makePatternBytes(FIVE_MIB, 10);
    const newPart1 = makePatternBytes(FIVE_MIB, 20);
    const part2 = makePatternBytes(1024, 30);

    await s3.send(
      new UploadPartCommand({
        Bucket: "audiobooks",
        Key: "overwrite.bin",
        UploadId: uploadId,
        PartNumber: 1,
        Body: oldPart1,
      }),
    );
    const u1New = await s3.send(
      new UploadPartCommand({
        Bucket: "audiobooks",
        Key: "overwrite.bin",
        UploadId: uploadId,
        PartNumber: 1,
        Body: newPart1,
      }),
    );
    const u2 = await s3.send(
      new UploadPartCommand({
        Bucket: "audiobooks",
        Key: "overwrite.bin",
        UploadId: uploadId,
        PartNumber: 2,
        Body: part2,
      }),
    );

    const gcCountRow = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM blobs WHERE gc_after IS NOT NULL",
    ).first<{ cnt: number }>();
    expect(gcCountRow?.cnt).toBe(1);

    await s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: "audiobooks",
        Key: "overwrite.bin",
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: u1New.ETag },
            { PartNumber: 2, ETag: u2.ETag },
          ],
        },
      }),
    );

    const range = await s3.send(
      new GetObjectCommand({
        Bucket: "audiobooks",
        Key: "overwrite.bin",
        Range: "bytes=0-15",
      }),
    );
    expect(await range.Body!.transformToByteArray()).toEqual(newPart1.slice(0, 16));
  });

  it("rejects small non-final parts, unsorted part order, mismatched ETag, and concurrent completes", async () => {
    const createRes = await s3.send(
      new CreateMultipartUploadCommand({ Bucket: "audiobooks", Key: "invalid.bin" }),
    );
    const uploadId = createRes.UploadId!;

    const smallPart = makePatternBytes(1024, 5);
    const p1 = await s3.send(
      new UploadPartCommand({
        Bucket: "audiobooks",
        Key: "invalid.bin",
        UploadId: uploadId,
        PartNumber: 1,
        Body: smallPart,
      }),
    );
    const p2 = await s3.send(
      new UploadPartCommand({
        Bucket: "audiobooks",
        Key: "invalid.bin",
        UploadId: uploadId,
        PartNumber: 2,
        Body: smallPart,
      }),
    );

    // Unsorted parts -> InvalidPartOrder
    await expect(
      s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: "audiobooks",
          Key: "invalid.bin",
          UploadId: uploadId,
          MultipartUpload: {
            Parts: [
              { PartNumber: 2, ETag: p2.ETag },
              { PartNumber: 1, ETag: p1.ETag },
            ],
          },
        }),
      ),
    ).rejects.toMatchObject({ name: "InvalidPartOrder" });

    // Mismatched ETag -> InvalidPart
    await expect(
      s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: "audiobooks",
          Key: "invalid.bin",
          UploadId: uploadId,
          MultipartUpload: {
            Parts: [
              { PartNumber: 1, ETag: '"00000000000000000000000000000000"' },
              { PartNumber: 2, ETag: p2.ETag },
            ],
          },
        }),
      ),
    ).rejects.toMatchObject({ name: "InvalidPart" });

    // Non-final part < 5 MiB -> EntityTooSmall
    await expect(
      s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: "audiobooks",
          Key: "invalid.bin",
          UploadId: uploadId,
          MultipartUpload: {
            Parts: [
              { PartNumber: 1, ETag: p1.ETag },
              { PartNumber: 2, ETag: p2.ETag },
            ],
          },
        }),
      ),
    ).rejects.toMatchObject({ name: "EntityTooSmall" });

    // Concurrent completion race on a valid single-part multipart upload
    const raceCreate = await s3.send(
      new CreateMultipartUploadCommand({ Bucket: "audiobooks", Key: "race.bin" }),
    );
    const raceId = raceCreate.UploadId!;
    const racePart = await s3.send(
      new UploadPartCommand({
        Bucket: "audiobooks",
        Key: "race.bin",
        UploadId: raceId,
        PartNumber: 1,
        Body: smallPart,
      }),
    );

    const results = await Promise.allSettled([
      s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: "audiobooks",
          Key: "race.bin",
          UploadId: raceId,
          MultipartUpload: { Parts: [{ PartNumber: 1, ETag: racePart.ETag }] },
        }),
      ),
      s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: "audiobooks",
          Key: "race.bin",
          UploadId: raceId,
          MultipartUpload: { Parts: [{ PartNumber: 1, ETag: racePart.ETag }] },
        }),
      ),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });

  it("aborts multipart uploads and enforces MAX_CHUNKS_PER_GET guard", async () => {
    const createRes = await s3.send(
      new CreateMultipartUploadCommand({ Bucket: "audiobooks", Key: "abort.bin" }),
    );
    const uploadId = createRes.UploadId!;
    await s3.send(
      new UploadPartCommand({
        Bucket: "audiobooks",
        Key: "abort.bin",
        UploadId: uploadId,
        PartNumber: 1,
        Body: makePatternBytes(1024, 9),
      }),
    );
    await s3.send(
      new AbortMultipartUploadCommand({
        Bucket: "audiobooks",
        Key: "abort.bin",
        UploadId: uploadId,
      }),
    );

    const mpCount = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM multipart_uploads WHERE upload_id = ?",
    )
      .bind(uploadId)
      .first<{ cnt: number }>();
    expect(mpCount?.cnt).toBe(0);

    const gcRow = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM blobs WHERE gc_after IS NOT NULL",
    ).first<{ cnt: number }>();
    expect(gcRow?.cnt).toBe(1);

    // Seed a 50-chunk object (> MAX_CHUNKS_PER_GET=45) directly in D1 and verify 503 SlowDown
    await s3.send(
      new PutObjectCommand({
        Bucket: "audiobooks",
        Key: "many-chunks.bin",
        Body: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    const baseObj = await testEnv.DB.prepare(
      "SELECT version_id FROM objects WHERE bucket = 'audiobooks' AND key = 'many-chunks.bin'",
    ).first<{ version_id: string }>();
    const existingPart = await testEnv.DB.prepare(
      "SELECT blob_id FROM object_parts WHERE version_id = ?",
    )
      .bind(baseObj!.version_id)
      .first<{ blob_id: string }>();

    const stmts: D1PreparedStatement[] = [
      testEnv.DB.prepare(
        "UPDATE objects SET size = 50, part_count = 50 WHERE version_id = ?",
      ).bind(baseObj!.version_id),
      testEnv.DB.prepare("DELETE FROM object_parts WHERE version_id = ?").bind(
        baseObj!.version_id,
      ),
    ];
    for (let i = 1; i <= 50; i++) {
      stmts.push(
        testEnv.DB.prepare(
          "INSERT INTO object_parts (version_id, part_number, blob_id, byte_offset, byte_length) VALUES (?, ?, ?, ?, 1)",
        ).bind(baseObj!.version_id, i, existingPart!.blob_id, i - 1),
      );
    }
    await testEnv.DB.batch(stmts);

    // Full GET exceeds MAX_CHUNKS_PER_GET=45 -> 503
    const fullResp = await SELF.fetch(
      await (async () => {
        const { AwsClient } = await import("aws4fetch");
        const aws = new AwsClient({
          accessKeyId: "testaccess",
          secretAccessKey: "testsecret1234567890",
          service: "s3",
          region: "us-east-1",
        });
        return aws.sign("https://gds3.local/audiobooks/many-chunks.bin");
      })(),
    );
    expect(fullResp.status).toBe(503);
    expect(await fullResp.text()).toContain("SlowDown");

    // Ranged GET of 10 bytes only touches 10 chunks -> succeeds
    const rangeRes = await s3.send(
      new GetObjectCommand({
        Bucket: "audiobooks",
        Key: "many-chunks.bin",
        Range: "bytes=0-9",
      }),
    );
    expect((await rangeRes.Body!.transformToByteArray()).byteLength).toBe(10);
  });
});
