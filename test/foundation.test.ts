import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Catalog, OBJECT_GC_GRACE_MS, nextPrefixUpperBound } from "../src/db/catalog.js";
import { DriveClient, DriveError } from "../src/drive/client.js";
import { GoogleTokenProvider, clearTokenCacheForTests } from "../src/drive/token.js";
import { parseConfig } from "../src/env.js";
import { md5Hex, sha256Hex } from "../src/util/crypto.js";
import { resetDatabase, type TestEnvBindings } from "./helpers/db.js";
import { FakeDriveServer } from "./helpers/fake-drive.js";

const testEnv = env as unknown as TestEnvBindings;

describe("Phase 1: Foundation, Drive adapter, and D1 catalog", () => {
  let driveServer: FakeDriveServer;
  let restoreFetch: () => void;

  beforeEach(async () => {
    clearTokenCacheForTests();
    await resetDatabase(testEnv);
    driveServer = new FakeDriveServer("root-folder-1");
    restoreFetch = driveServer.installGlobalFetchMock();
  });

  afterEach(() => {
    restoreFetch();
  });

  it("caches OAuth tokens with single-flight dedupe and refreshes on 401", async () => {
    const tokenProvider = new GoogleTokenProvider({
      tokenUrl: "https://oauth2.googleapis.com/token",
      clientId: "cid",
      clientSecret: "csec",
      refreshToken: "rtok",
      sleep: async () => {},
    });

    const [t1, t2, t3] = await Promise.all([
      tokenProvider.getAccessToken(),
      tokenProvider.getAccessToken(),
      tokenProvider.getAccessToken(),
    ]);
    expect(t1).toBe(t2);
    expect(t2).toBe(t3);
    expect(driveServer.tokenCalls).toBe(1);

    const drive = new DriveClient(tokenProvider, "root-folder-1", undefined, async () => {});
    driveServer.failNext401Once = true;
    const folderId = await drive.ensureFolder("_catalog");
    expect(folderId).toBeTruthy();
    // 401 triggered invalidation + second token fetch
    expect(driveServer.tokenCalls).toBe(2);
  });

  it("retries 429 on upload init and supports streaming upload, Range download, and idempotent delete", async () => {
    const cfg = parseConfig(testEnv);
    const tokenProvider = new GoogleTokenProvider({
      tokenUrl: cfg.gdriveTokenUrl,
      clientId: cfg.gdriveClientId,
      clientSecret: cfg.gdriveClientSecret,
      refreshToken: cfg.gdriveRefreshToken,
      sleep: async () => {},
    });
    const drive = new DriveClient(tokenProvider, cfg.gdriveRootFolderId, cfg.gdriveApiBase, async () => {});

    const payload = new TextEncoder().encode("hello gds3 streaming blob!");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.slice(0, 10));
        controller.enqueue(payload.slice(10));
        controller.close();
      },
    });

    driveServer.nextUploadInitFailures = [429];
    const uploaded = await drive.uploadBlob({
      blobId: "blob-1",
      body: stream,
      contentLength: payload.byteLength,
    });

    expect(uploaded.size).toBe(payload.byteLength);
    expect(uploaded.md5Checksum).toBe(md5Hex(payload));
    expect(uploaded.sha256Checksum).toBe(await sha256Hex(payload));

    const rangeResp = await drive.downloadRange(uploaded.id, { start: 6, end: 9 });
    expect(rangeResp.status).toBe(206);
    expect(await rangeResp.text()).toBe("gds3");

    await drive.deleteFile(uploaded.id);
    // Second delete hits 404 and succeeds idempotently
    await drive.deleteFile(uploaded.id);
    expect(await drive.getFileMetadata(uploaded.id)).toBeNull();
  });

  it("validates D1 atomic overwrite grace window never shrinks", async () => {
    const catalog = new Catalog(testEnv.DB);
    await catalog.createBucket("photos", 1000);

    await catalog.commitSinglePartObject({
      bucket: "photos",
      key: "a.jpg",
      versionId: "v1",
      now: 1000,
      headers: {
        contentType: "image/jpeg",
        contentEncoding: null,
        contentDisposition: null,
        cacheControl: null,
        userMetadata: {},
      },
      blob: {
        id: "b1",
        driveFileId: "df1",
        size: 100,
        md5: "m1",
        sha256: "s1",
      },
    });

    // Overwrite at t = 10_000 -> b1 gets gc_after = 10_000 + 600_000
    await catalog.commitSinglePartObject({
      bucket: "photos",
      key: "a.jpg",
      versionId: "v2",
      now: 10_000,
      headers: {
        contentType: "image/jpeg",
        contentEncoding: null,
        contentDisposition: null,
        cacheControl: null,
        userMetadata: {},
      },
      blob: {
        id: "b2",
        driveFileId: "df2",
        size: 200,
        md5: "m2",
        sha256: "s2",
      },
    });

    const b1Row = await testEnv.DB.prepare("SELECT gc_after FROM blobs WHERE id = 'b1'").first<{
      gc_after: number | null;
    }>();
    expect(b1Row?.gc_after).toBe(10_000 + OBJECT_GC_GRACE_MS);

    // Zero-byte object commit stores part_count = 0 and no object_parts
    await catalog.commitSinglePartObject({
      bucket: "photos",
      key: "empty.txt",
      versionId: "v-empty",
      now: 20_000,
      headers: {
        contentType: "text/plain",
        contentEncoding: null,
        contentDisposition: null,
        cacheControl: null,
        userMetadata: {},
      },
      blob: null,
    });
    const emptyObj = await catalog.getObject("photos", "empty.txt");
    expect(emptyObj?.size).toBe(0);
    expect(emptyObj?.part_count).toBe(0);
  });

  it("computes nextPrefixUpperBound accurately across ASCII, UTF-8, and max code points", () => {
    expect(nextPrefixUpperBound("")).toBeNull();
    expect(nextPrefixUpperBound("a/")).toBe("a0");
    expect(nextPrefixUpperBound("abc")).toBe("abd");
    expect(nextPrefixUpperBound("\uD7FF")).toBe("\uE000");
    expect(nextPrefixUpperBound("\u{10FFFF}")).toBeNull();
    expect(nextPrefixUpperBound("a\u{10FFFF}")).toBe("b");
  });

  it("surfaces non-retryable DriveError on 400 upload failure", async () => {
    const tokenProvider = new GoogleTokenProvider({
      tokenUrl: "https://oauth2.googleapis.com/token",
      clientId: "cid",
      clientSecret: "csec",
      refreshToken: "rtok",
      sleep: async () => {},
    });
    const drive = new DriveClient(tokenProvider, "root-folder-1", undefined, async () => {});
    driveServer.nextUploadInitFailures = [400];

    await expect(
      drive.uploadBlob({ blobId: "bad", body: new Uint8Array([1, 2]), contentLength: 2 }),
    ).rejects.toBeInstanceOf(DriveError);
  });
});
