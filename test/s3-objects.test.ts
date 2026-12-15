import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { AwsClient } from "aws4fetch";
import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearTokenCacheForTests } from "../src/drive/token.js";
import { base64ToHex, md5Bytes, sha256Hex } from "../src/util/crypto.js";
import { resetDatabase, type TestEnvBindings } from "./helpers/db.js";
import { FakeDriveServer } from "./helpers/fake-drive.js";
import { createWorkerS3Client } from "./helpers/s3-client.js";

const testEnv = env as unknown as TestEnvBindings;

describe("Phase 2: Core S3 Bucket & Object Operations", () => {
  let driveServer: FakeDriveServer;
  let restoreFetch: () => void;
  let s3: S3Client;

  beforeEach(async () => {
    clearTokenCacheForTests();
    await resetDatabase(testEnv);
    driveServer = new FakeDriveServer("root-folder-1");
    restoreFetch = driveServer.installGlobalFetchMock();
    s3 = createWorkerS3Client();
  });

  afterEach(() => {
    restoreFetch();
  });

  it("redirects unauthenticated browser GET / to /_ui while serving ListBuckets to S3 clients", async () => {
    const anonResp = await SELF.fetch("https://gds3.local/", { redirect: "manual" });
    expect(anonResp.status).toBe(302);
    expect(anonResp.headers.get("Location")).toBe("/_ui");

    await s3.send(new CreateBucketCommand({ Bucket: "photos" }));
    await s3.send(new CreateBucketCommand({ Bucket: "audiobooks" }));

    const listRes = await s3.send(new ListBucketsCommand({}));
    expect(listRes.Buckets?.map((b) => b.Name)).toEqual(["audiobooks", "photos"]);

    await s3.send(new HeadBucketCommand({ Bucket: "photos" }));
    await s3.send(new DeleteBucketCommand({ Bucket: "audiobooks" }));
    await expect(s3.send(new HeadBucketCommand({ Bucket: "audiobooks" }))).rejects.toThrow();
  });

  it("puts, heads, gets, ranges, copies, and deletes objects including 0-byte objects", async () => {
    await s3.send(new CreateBucketCommand({ Bucket: "media" }));

    // 0-byte object should not hit Drive
    await s3.send(
      new PutObjectCommand({
        Bucket: "media",
        Key: "folder/.keep",
        Body: new Uint8Array(0),
        ContentType: "text/plain",
      }),
    );
    expect(driveServer.files.size).toBe(1); // only root folder

    const emptyGet = await s3.send(new GetObjectCommand({ Bucket: "media", Key: "folder/.keep" }));
    expect(await emptyGet.Body?.transformToByteArray()).toEqual(new Uint8Array(0));
    await expect(
      s3.send(
        new GetObjectCommand({
          Bucket: "media",
          Key: "folder/.keep",
          Range: "bytes=0-0",
        }),
      ),
    ).rejects.toThrow();

    // Real binary object with metadata
    const payload = new Uint8Array(4096);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 31) & 0xff;
    }

    const putRes = await s3.send(
      new PutObjectCommand({
        Bucket: "media",
        Key: "photos/beach sunset.jpg",
        Body: payload,
        ContentType: "image/jpeg",
        CacheControl: "max-age=3600",
        Metadata: { camera: "x100vi" },
      }),
    );
    expect(putRes.ETag).toBeTruthy();

    const headRes = await s3.send(
      new HeadObjectCommand({ Bucket: "media", Key: "photos/beach sunset.jpg" }),
    );
    expect(headRes.ContentLength).toBe(4096);
    expect(headRes.ContentType).toBe("image/jpeg");
    expect(headRes.CacheControl).toBe("max-age=3600");
    expect(headRes.Metadata?.camera).toBe("x100vi");

    // Range GET
    const rangeRes = await s3.send(
      new GetObjectCommand({
        Bucket: "media",
        Key: "photos/beach sunset.jpg",
        Range: "bytes=100-199",
      }),
    );
    expect(rangeRes.ContentRange).toBe("bytes 100-199/4096");
    expect(await rangeRes.Body?.transformToByteArray()).toEqual(payload.slice(100, 200));

    // Suffix Range GET
    const suffixRes = await s3.send(
      new GetObjectCommand({
        Bucket: "media",
        Key: "photos/beach sunset.jpg",
        Range: "bytes=-64",
      }),
    );
    expect(await suffixRes.Body?.transformToByteArray()).toEqual(payload.slice(4096 - 64));

    // If-None-Match -> 304
    const aws = new AwsClient({
      accessKeyId: "testaccess",
      secretAccessKey: "testsecret1234567890",
      service: "s3",
      region: "us-east-1",
    });
    const signed304 = await aws.sign(
      "https://gds3.local/media/photos/beach%20sunset.jpg",
      { headers: { "if-none-match": putRes.ETag! } },
    );
    const resp304 = await SELF.fetch(signed304);
    expect(resp304.status).toBe(304);

    // Zero-copy CopyObject (same Drive file count!)
    const filesBeforeCopy = driveServer.files.size;
    await s3.send(
      new CopyObjectCommand({
        Bucket: "media",
        Key: "archive/beach-copy.jpg",
        CopySource: "media/photos/beach%20sunset.jpg",
      }),
    );
    expect(driveServer.files.size).toBe(filesBeforeCopy);

    const copyGet = await s3.send(
      new GetObjectCommand({ Bucket: "media", Key: "archive/beach-copy.jpg" }),
    );
    expect(await copyGet.Body?.transformToByteArray()).toEqual(payload);

    // Cannot delete non-empty bucket
    await expect(
      s3.send(new DeleteBucketCommand({ Bucket: "media" })),
    ).rejects.toThrow();

    // Delete individual + batch
    await s3.send(
      new DeleteObjectCommand({ Bucket: "media", Key: "photos/beach sunset.jpg" }),
    );
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: "media",
        Delete: {
          Objects: [{ Key: "folder/.keep" }, { Key: "archive/beach-copy.jpg" }],
        },
      }),
    );
    await s3.send(new DeleteBucketCommand({ Bucket: "media" }));
  });

  it("handles aws-chunked uploads and rejects checksum mismatches with Drive rollback", async () => {
    await s3.send(new CreateBucketCommand({ Bucket: "verify" }));
    const aws = new AwsClient({
      accessKeyId: "testaccess",
      secretAccessKey: "testsecret1234567890",
      service: "s3",
      region: "us-east-1",
    });

    const data = new TextEncoder().encode("chunked payload bytes!");
    const dataSha = await sha256Hex(data);
    const dataShaB64 = btoa(
      String.fromCharCode(...dataSha.match(/../g)!.map((h) => Number.parseInt(h, 16))),
    );
    const frame =
      `${data.byteLength.toString(16)}\r\n` +
      `chunked payload bytes!\r\n` +
      `0\r\n` +
      `x-amz-checksum-sha256:${dataShaB64}\r\n` +
      `\r\n`;

    const signedChunked = await aws.sign("https://gds3.local/verify/chunked.txt", {
      method: "PUT",
      headers: {
        "x-amz-content-sha256": "STREAMING-UNSIGNED-PAYLOAD-TRAILER",
        "x-amz-decoded-content-length": String(data.byteLength),
        "x-amz-trailer": "x-amz-checksum-sha256",
        "content-encoding": "aws-chunked, gzip",
        "content-type": "text/plain",
      },
      body: frame,
    });
    const chunkedResp = await SELF.fetch(signedChunked);
    expect(chunkedResp.status).toBe(200);

    const objRow = await testEnv.DB.prepare(
      "SELECT content_encoding, size FROM objects WHERE bucket = 'verify' AND key = 'chunked.txt'",
    ).first<{ content_encoding: string | null; size: number }>();
    expect(objRow?.size).toBe(data.byteLength);
    expect(objRow?.content_encoding).toBe("gzip");

    // Checksum mismatch triggers Drive rollback + 400
    const badData = new TextEncoder().encode("tamper test");
    const wrongMd5B64 = btoa(String.fromCharCode(...md5Bytes(new TextEncoder().encode("other"))));
    const filesBeforeBad = driveServer.files.size;

    const badReq = await aws.sign("https://gds3.local/verify/bad.txt", {
      method: "PUT",
      headers: {
        "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
        "content-md5": wrongMd5B64,
      },
      body: badData,
    });
    const badResp = await SELF.fetch(badReq);
    expect(badResp.status).toBe(400);
    expect(await badResp.text()).toContain("BadDigest");
    expect(driveServer.files.size).toBe(filesBeforeBad);
    const missingRow = await testEnv.DB.prepare(
      "SELECT key FROM objects WHERE bucket = 'verify' AND key = 'bad.txt'",
    ).first();
    expect(missingRow).toBeNull();
    expect(base64ToHex(wrongMd5B64)).toBeTruthy();
  });

  it("supports ListObjectsV2 and v1 with prefix, delimiter jumping, and pagination", async () => {
    await s3.send(new CreateBucketCommand({ Bucket: "lib" }));
    const keys = [
      "README.txt",
      "books/a/01.mp3",
      "books/a/02.mp3",
      "books/b/01.mp3",
      "photos/01.jpg",
      "photos/02.jpg",
      "z.txt",
    ];
    for (const k of keys) {
      await s3.send(
        new PutObjectCommand({ Bucket: "lib", Key: k, Body: new Uint8Array(0) }),
      );
    }

    // Delimiter listing with pagination max-keys=2
    const page1 = await s3.send(
      new ListObjectsV2Command({
        Bucket: "lib",
        Delimiter: "/",
        MaxKeys: 2,
      }),
    );
    expect(page1.Contents?.map((c) => c.Key)).toEqual(["README.txt"]);
    expect(page1.CommonPrefixes?.map((p) => p.Prefix)).toEqual(["books/"]);
    expect(page1.IsTruncated).toBe(true);

    const page2 = await s3.send(
      new ListObjectsV2Command({
        Bucket: "lib",
        Delimiter: "/",
        MaxKeys: 2,
        ContinuationToken: page1.NextContinuationToken,
      }),
    );
    expect(page2.CommonPrefixes?.map((p) => p.Prefix)).toEqual(["photos/"]);
    expect(page2.Contents?.map((c) => c.Key)).toEqual(["z.txt"]);
    expect(page2.IsTruncated).toBe(false);

    // Prefix + delimiter
    const booksDir = await s3.send(
      new ListObjectsV2Command({
        Bucket: "lib",
        Prefix: "books/",
        Delimiter: "/",
      }),
    );
    expect(booksDir.CommonPrefixes?.map((p) => p.Prefix)).toEqual(["books/a/", "books/b/"]);
    expect(booksDir.Contents ?? []).toEqual([]);

    // ListObjects v1
    const v1 = await s3.send(
      new ListObjectsCommand({
        Bucket: "lib",
        Prefix: "photos/",
      }),
    );
    expect(v1.Contents?.map((c) => c.Key)).toEqual(["photos/01.jpg", "photos/02.jpg"]);
  });
});
