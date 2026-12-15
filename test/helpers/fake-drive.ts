import { vi } from "vitest";
import { md5Hex, sha256Hex } from "../../src/util/crypto.js";

export interface StoredDriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
  content: Uint8Array;
  md5Checksum: string;
  sha256Checksum: string;
  trashed: boolean;
  createdTime: string;
}

interface UploadSession {
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
}

export class FakeDriveServer {
  readonly files = new Map<string, StoredDriveFile>();
  private readonly sessions = new Map<string, UploadSession>();
  private nextId = 1;
  private tokenCounter = 1;

  tokenCalls = 0;
  validTokens = new Set<string>();
  nextTokenFailures: number[] = [];
  nextUploadInitFailures: number[] = [];
  nextDownloadFailures: number[] = [];
  nextDeleteFailures: number[] = [];
  forceBadSha256OnNextUpload = false;
  forceBadMd5OnNextUpload = false;
  failNext401Once = false;

  constructor(rootFolderId = "root-folder-1") {
    this.files.set(rootFolderId, {
      id: rootFolderId,
      name: "gds3-root",
      mimeType: "application/vnd.google-apps.folder",
      parents: [],
      appProperties: {},
      content: new Uint8Array(0),
      md5Checksum: "",
      sha256Checksum: "",
      trashed: false,
      createdTime: new Date().toISOString(),
    });
  }

  installGlobalFetchMock(): () => void {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => this.handleFetch(input, init),
    );
    return () => spy.mockRestore();
  }

  async handleFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);

    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
      this.tokenCalls += 1;
      const failStatus = this.nextTokenFailures.shift();
      if (failStatus) {
        return new Response(JSON.stringify({ error: "injected_token_error" }), {
          status: failStatus,
          headers: { "Content-Type": "application/json" },
        });
      }
      const token = `fake-access-token-${this.tokenCounter++}`;
      this.validTokens.add(token);
      return new Response(
        JSON.stringify({ access_token: token, expires_in: 3600, token_type: "Bearer" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.hostname === "www.googleapis.com") {
      if (this.failNext401Once) {
        this.failNext401Once = false;
        return new Response(JSON.stringify({ error: { code: 401, message: "Expired" } }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      const auth = req.headers.get("Authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!this.validTokens.has(token)) {
        return new Response(JSON.stringify({ error: { code: 401, message: "Unauthorized" } }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Resumable upload initiation
      if (req.method === "POST" && url.pathname === "/upload/drive/v3/files") {
        const failStatus = this.nextUploadInitFailures.shift();
        if (failStatus) {
          return new Response("injected init failure", { status: failStatus });
        }
        const meta = (await req.json()) as {
          name?: string;
          parents?: string[];
          appProperties?: Record<string, string>;
        };
        const sessionId = `sess_${this.nextId++}`;
        this.sessions.set(sessionId, {
          name: meta.name ?? `file_${sessionId}`,
          mimeType: req.headers.get("X-Upload-Content-Type") ?? "application/octet-stream",
          parents: meta.parents ?? [],
          appProperties: meta.appProperties ?? {},
        });
        return new Response(null, {
          status: 200,
          headers: {
            Location: `https://www.googleapis.com/upload/drive/v3/sessions/${sessionId}`,
          },
        });
      }

      // Resumable upload PUT
      if (req.method === "PUT" && url.pathname.startsWith("/upload/drive/v3/sessions/")) {
        const sessionId = url.pathname.slice("/upload/drive/v3/sessions/".length);
        const session = this.sessions.get(sessionId);
        if (!session) {
          return new Response("Unknown upload session", { status: 404 });
        }
        this.sessions.delete(sessionId);

        const bytes = new Uint8Array(await req.arrayBuffer());
        const fileId = `drive_file_${this.nextId++}`;
        let md5 = md5Hex(bytes);
        let sha256 = await sha256Hex(bytes);
        if (this.forceBadSha256OnNextUpload) {
          this.forceBadSha256OnNextUpload = false;
          sha256 = "0".repeat(64);
        }
        if (this.forceBadMd5OnNextUpload) {
          this.forceBadMd5OnNextUpload = false;
          md5 = "0".repeat(32);
        }

        const stored: StoredDriveFile = {
          id: fileId,
          name: session.name,
          mimeType: session.mimeType,
          parents: session.parents,
          appProperties: session.appProperties,
          content: bytes,
          md5Checksum: md5,
          sha256Checksum: sha256,
          trashed: false,
          createdTime: new Date().toISOString(),
        };
        this.files.set(fileId, stored);

        return new Response(
          JSON.stringify({
            id: stored.id,
            size: String(bytes.byteLength),
            md5Checksum: stored.md5Checksum,
            sha256Checksum: stored.sha256Checksum,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Create folder
      if (req.method === "POST" && url.pathname === "/drive/v3/files") {
        const meta = (await req.json()) as {
          name?: string;
          mimeType?: string;
          parents?: string[];
          appProperties?: Record<string, string>;
        };
        const id = `drive_folder_${this.nextId++}`;
        this.files.set(id, {
          id,
          name: meta.name ?? "untitled",
          mimeType: meta.mimeType ?? "application/vnd.google-apps.folder",
          parents: meta.parents ?? [],
          appProperties: meta.appProperties ?? {},
          content: new Uint8Array(0),
          md5Checksum: "",
          sha256Checksum: "",
          trashed: false,
          createdTime: new Date().toISOString(),
        });
        return new Response(JSON.stringify({ id }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      // List files
      if (req.method === "GET" && url.pathname === "/drive/v3/files") {
        const q = url.searchParams.get("q") ?? "";
        const pageSize = Number(url.searchParams.get("pageSize") ?? "100");
        const pageToken = Number(url.searchParams.get("pageToken") ?? "0");
        const matched = [...this.files.values()].filter((f) => matchesDriveQuery(f, q));
        matched.sort((a, b) => a.name.localeCompare(b.name));
        const slice = matched.slice(pageToken, pageToken + pageSize);
        const nextPageToken =
          pageToken + pageSize < matched.length ? String(pageToken + pageSize) : undefined;
        return new Response(
          JSON.stringify({
            nextPageToken,
            files: slice.map((f) => ({
              id: f.id,
              name: f.name,
              size: String(f.content.byteLength),
              md5Checksum: f.md5Checksum,
              sha256Checksum: f.sha256Checksum,
              trashed: f.trashed,
              createdTime: f.createdTime,
            })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Single file GET / DELETE
      if (url.pathname.startsWith("/drive/v3/files/")) {
        const fileId = decodeURIComponent(url.pathname.slice("/drive/v3/files/".length));
        const file = this.files.get(fileId);

        if (req.method === "DELETE") {
          const failStatus = this.nextDeleteFailures.shift();
          if (failStatus) {
            return new Response("injected delete failure", { status: failStatus });
          }
          if (!file) {
            return new Response(JSON.stringify({ error: { code: 404, message: "Not found" } }), {
              status: 404,
            });
          }
          this.files.delete(fileId);
          return new Response(null, { status: 204 });
        }

        if (req.method === "GET") {
          if (url.searchParams.get("alt") === "media") {
            const failStatus = this.nextDownloadFailures.shift();
            if (failStatus) {
              return new Response("injected download failure", { status: failStatus });
            }
          }
          if (!file || file.trashed) {
            return new Response(JSON.stringify({ error: { code: 404, message: "Not found" } }), {
              status: 404,
            });
          }
          if (url.searchParams.get("alt") === "media") {
            const rangeHdr = req.headers.get("Range");
            if (rangeHdr) {
              const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr);
              if (!match) {
                return new Response("Invalid Range", { status: 416 });
              }
              const start = Number(match[1]);
              const end = Math.min(Number(match[2]), file.content.byteLength - 1);
              if (start > end || start >= file.content.byteLength) {
                return new Response("Unsatisfiable Range", { status: 416 });
              }
              const slice = file.content.slice(start, end + 1);
              return new Response(slice, {
                status: 206,
                headers: {
                  "Content-Length": String(slice.byteLength),
                  "Content-Range": `bytes ${start}-${end}/${file.content.byteLength}`,
                },
              });
            }
            return new Response(file.content.slice(), {
              status: 200,
              headers: { "Content-Length": String(file.content.byteLength) },
            });
          }

          return new Response(
            JSON.stringify({
              id: file.id,
              name: file.name,
              size: String(file.content.byteLength),
              md5Checksum: file.md5Checksum,
              sha256Checksum: file.sha256Checksum,
              trashed: file.trashed,
              createdTime: file.createdTime,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
      }
    }

    return new Response(`Unhandled fake fetch: ${req.method} ${req.url}`, { status: 500 });
  }
}

function matchesDriveQuery(file: StoredDriveFile, q: string): boolean {
  if (!q) return true;
  const parentMatch = /'([^']+)' in parents/.exec(q);
  if (parentMatch && !file.parents.includes(parentMatch[1]!)) {
    return false;
  }
  const nameMatch = /name = '((?:\\'|[^'])+)'/.exec(q);
  if (nameMatch) {
    const expected = nameMatch[1]!.replace(/\\'/g, "'").replace(/\\\\/g, "\\");
    if (file.name !== expected) {
      return false;
    }
  }
  const mimeMatch = /mimeType = '([^']+)'/.exec(q);
  if (mimeMatch && file.mimeType !== mimeMatch[1]!) {
    return false;
  }
  if (q.includes("trashed = false") && file.trashed) {
    return false;
  }
  const appPropMatch = /appProperties has \{ key='([^']+)' \}/.exec(q);
  if (appPropMatch && !(appPropMatch[1]! in file.appProperties)) {
    return false;
  }
  const createdBeforeMatch = /createdTime < '([^']+)'/.exec(q);
  if (createdBeforeMatch && file.createdTime >= createdBeforeMatch[1]!) {
    return false;
  }
  return true;
}
