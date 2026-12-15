import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearTokenCacheForTests } from "../src/drive/token.js";
import { resetDatabase, type TestEnvBindings } from "./helpers/db.js";
import { FakeDriveServer } from "./helpers/fake-drive.js";

const testEnv = env as unknown as TestEnvBindings;

function extractCookiePair(setCookie: string): string {
  return setCookie.split(";")[0]!.trim();
}

describe("Phase 5: Web UI Auth, CSP Headers, and JSON API", () => {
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

  it("serves monochrome HTML with strict per-request CSP nonce and security headers", async () => {
    const r1 = await SELF.fetch("https://gds3.local/_ui");
    const r2 = await SELF.fetch("https://gds3.local/_ui");
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r1.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(r1.headers.get("X-Frame-Options")).toBe("DENY");
    expect(r1.headers.get("Strict-Transport-Security")).toContain("max-age=");

    const csp1 = r1.headers.get("Content-Security-Policy")!;
    const csp2 = r2.headers.get("Content-Security-Policy")!;
    expect(csp1).toContain("default-src 'none'");
    expect(csp1).toContain("script-src 'nonce-");
    expect(csp1).toContain("style-src 'nonce-");
    expect(csp1).not.toBe(csp2);

    const html = await r1.text();
    const nonceMatch = /script-src 'nonce-([0-9a-f]+)'/.exec(csp1);
    expect(nonceMatch).toBeTruthy();
    expect(html).toContain(`<style nonce="${nonceMatch![1]}">`);
    expect(html).toContain(`<script nonce="${nonceMatch![1]}">`);
  });

  it("enforces session auth, password/S3-key login, CSRF guard, and UI API lifecycle", async () => {
    // Unauthenticated API blocked
    const unauth = await SELF.fetch("https://gds3.local/_ui/api/status");
    expect(unauth.status).toBe(401);

    // Missing CSRF header blocked on POST
    const noCsrf = await SELF.fetch("https://gds3.local/_ui/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "admin-pass" }),
    });
    expect(noCsrf.status).toBe(403);

    // Wrong password rejected
    const badLogin = await SELF.fetch("https://gds3.local/_ui/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-GDS3-CSRF": "1" },
      body: JSON.stringify({ password: "wrong" }),
    });
    expect(badLogin.status).toBe(401);

    // Password login succeeds and sets secure HttpOnly SameSite=Strict cookie
    const pwLogin = await SELF.fetch("https://gds3.local/_ui/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-GDS3-CSRF": "1" },
      body: JSON.stringify({ password: "admin-pass" }),
    });
    expect(pwLogin.status).toBe(200);
    const pwSetCookie = pwLogin.headers.get("Set-Cookie")!;
    expect(pwSetCookie).toContain("HttpOnly");
    expect(pwSetCookie).toContain("SameSite=Strict");
    expect(pwSetCookie).toContain("Secure");
    expect(pwSetCookie).toContain("Path=/_ui");

    // S3 key login also works
    const keyLogin = await SELF.fetch("https://gds3.local/_ui/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-GDS3-CSRF": "1" },
      body: JSON.stringify({
        accessKeyId: "testaccess",
        secretAccessKey: "testsecret1234567890",
      }),
    });
    expect(keyLogin.status).toBe(200);
    const cookie = extractCookiePair(keyLogin.headers.get("Set-Cookie")!);

    // Create bucket
    const createB = await SELF.fetch("https://gds3.local/_ui/api/buckets", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GDS3-CSRF": "1",
        Cookie: cookie,
      },
      body: JSON.stringify({ name: "ui-photos" }),
    });
    expect(createB.status).toBe(201);

    // Presign PUT and upload via presigned S3 URL
    const presignPut = await SELF.fetch(
      "https://gds3.local/_ui/api/buckets/ui-photos/presign",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GDS3-CSRF": "1",
          Cookie: cookie,
        },
        body: JSON.stringify({
          key: "2026/sample.txt",
          method: "PUT",
          expiresSeconds: 3600,
        }),
      },
    );
    expect(presignPut.status).toBe(200);
    const { url: putUrl } = (await presignPut.json()) as { url: string };

    const putResp = await SELF.fetch(putUrl, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: "hello from ui uploader!",
    });
    expect(putResp.status).toBe(200);

    // Status + list + inspect + range content
    const statusResp = await SELF.fetch("https://gds3.local/_ui/api/status", {
      headers: { Cookie: cookie },
    });
    const statusJson = (await statusResp.json()) as {
      stats: { totalObjects: number };
      buckets: Array<{ name: string; object_count: number }>;
    };
    expect(statusJson.stats.totalObjects).toBe(1);
    expect(statusJson.buckets[0]).toMatchObject({ name: "ui-photos", object_count: 1 });

    const listResp = await SELF.fetch(
      "https://gds3.local/_ui/api/buckets/ui-photos/objects?prefix=&delimiter=/",
      { headers: { Cookie: cookie } },
    );
    const listJson = (await listResp.json()) as { commonPrefixes: string[] };
    expect(listJson.commonPrefixes).toEqual(["2026/"]);

    const metaResp = await SELF.fetch(
      "https://gds3.local/_ui/api/buckets/ui-photos/object?key=2026%2Fsample.txt",
      { headers: { Cookie: cookie } },
    );
    const metaJson = (await metaResp.json()) as {
      size: number;
      parts: Array<{ partNumber: number }>;
    };
    expect(metaJson.size).toBe(23);
    expect(metaJson.parts).toHaveLength(1);

    const rangeResp = await SELF.fetch(
      "https://gds3.local/_ui/api/buckets/ui-photos/content?key=2026%2Fsample.txt",
      { headers: { Cookie: cookie, Range: "bytes=6-9" } },
    );
    expect(rangeResp.status).toBe(206);
    expect(await rangeResp.text()).toBe("from");

    // Presign GET URL works directly
    const presignGet = await SELF.fetch(
      "https://gds3.local/_ui/api/buckets/ui-photos/presign",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GDS3-CSRF": "1",
          Cookie: cookie,
        },
        body: JSON.stringify({
          key: "2026/sample.txt",
          method: "GET",
          expiresSeconds: 86400,
        }),
      },
    );
    const { url: getUrl } = (await presignGet.json()) as { url: string };
    const dlResp = await SELF.fetch(getUrl);
    expect(dlResp.status).toBe(200);
    expect(await dlResp.text()).toBe("hello from ui uploader!");

    // Rename & delete & logout
    const renameResp = await SELF.fetch(
      "https://gds3.local/_ui/api/buckets/ui-photos/copy",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GDS3-CSRF": "1",
          Cookie: cookie,
        },
        body: JSON.stringify({
          sourceKey: "2026/sample.txt",
          destBucket: "ui-photos",
          destKey: "2026/renamed.txt",
          deleteSource: true,
        }),
      },
    );
    expect(renameResp.status).toBe(200);

    await SELF.fetch(
      "https://gds3.local/_ui/api/buckets/ui-photos/object?key=2026%2Frenamed.txt",
      {
        method: "DELETE",
        headers: { "X-GDS3-CSRF": "1", Cookie: cookie },
      },
    );
    const delBucket = await SELF.fetch("https://gds3.local/_ui/api/buckets/ui-photos", {
      method: "DELETE",
      headers: { "X-GDS3-CSRF": "1", Cookie: cookie },
    });
    expect(delBucket.status).toBe(200);

    const logout = await SELF.fetch("https://gds3.local/_ui/api/logout", {
      method: "POST",
      headers: { "X-GDS3-CSRF": "1", Cookie: cookie },
    });
    expect(logout.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });
});
