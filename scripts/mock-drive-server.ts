import crypto from "node:crypto";
import http from "node:http";

interface StoredFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
  content: Buffer;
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

const port = Number(process.env.MOCK_DRIVE_PORT || process.env.PORT || 9095);
const rootFolderId = process.env.GDRIVE_ROOT_FOLDER_ID || "root-folder-1";

const files = new Map<string, StoredFile>();
const sessions = new Map<string, UploadSession>();
let nextId = 1;
let tokenCounter = 1;
const validTokens = new Set<string>();

files.set(rootFolderId, {
  id: rootFolderId,
  name: "gds3-root",
  mimeType: "application/vnd.google-apps.folder",
  parents: [],
  appProperties: {},
  content: Buffer.alloc(0),
  md5Checksum: "",
  sha256Checksum: "",
  trashed: false,
  createdTime: new Date().toISOString(),
});

async function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sendJson(res: http.ServerResponse, status: number, obj: unknown): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function matchesQuery(file: StoredFile, q: string): boolean {
  if (!q) return true;
  const parentMatch = /'([^']+)' in parents/.exec(q);
  if (parentMatch && !file.parents.includes(parentMatch[1]!)) return false;
  const nameMatch = /name = '((?:\\'|[^'])+)'/.exec(q);
  if (nameMatch) {
    const expected = nameMatch[1]!.replace(/\\'/g, "'").replace(/\\\\/g, "\\");
    if (file.name !== expected) return false;
  }
  const mimeMatch = /mimeType = '([^']+)'/.exec(q);
  if (mimeMatch && file.mimeType !== mimeMatch[1]!) return false;
  if (q.includes("trashed = false") && file.trashed) return false;
  const appPropMatch = /appProperties has \{ key='([^']+)' \}/.exec(q);
  if (appPropMatch && !(appPropMatch[1]! in file.appProperties)) return false;
  const createdBefore = /createdTime < '([^']+)'/.exec(q);
  if (createdBefore && file.createdTime >= createdBefore[1]!) return false;
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    const method = (req.method || "GET").toUpperCase();

    if (method === "POST" && reqUrl.pathname === "/token") {
      await readBodyBuffer(req);
      const token = `mock-token-${tokenCounter++}`;
      validTokens.add(token);
      return sendJson(res, 200, {
        access_token: token,
        expires_in: 3600,
        token_type: "Bearer",
      });
    }

    const auth = req.headers.authorization || "";
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!validTokens.has(bearer)) {
      return sendJson(res, 401, { error: { code: 401, message: "Unauthorized" } });
    }

    if (method === "POST" && reqUrl.pathname === "/upload/drive/v3/files") {
      const raw = await readBodyBuffer(req);
      const meta = JSON.parse(raw.toString("utf8")) as {
        name?: string;
        parents?: string[];
        appProperties?: Record<string, string>;
      };
      const sessionId = `sess_${nextId++}`;
      sessions.set(sessionId, {
        name: meta.name ?? `file_${sessionId}`,
        mimeType: String(req.headers["x-upload-content-type"] || "application/octet-stream"),
        parents: meta.parents ?? [],
        appProperties: meta.appProperties ?? {},
      });
      res.writeHead(200, {
        Location: `http://127.0.0.1:${port}/upload/drive/v3/sessions/${sessionId}`,
        "Content-Length": "0",
      });
      res.end();
      return;
    }

    if (method === "PUT" && reqUrl.pathname.startsWith("/upload/drive/v3/sessions/")) {
      const sessionId = reqUrl.pathname.slice("/upload/drive/v3/sessions/".length);
      const session = sessions.get(sessionId);
      if (!session) {
        return sendJson(res, 404, { error: "Session not found" });
      }
      sessions.delete(sessionId);

      const md5Hash = crypto.createHash("md5");
      const shaHash = crypto.createHash("sha256");
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        md5Hash.update(b);
        shaHash.update(b);
        chunks.push(b);
      }
      const content = Buffer.concat(chunks);
      const md5Checksum = md5Hash.digest("hex");
      const sha256Checksum = shaHash.digest("hex");
      const fileId = `drive_file_${nextId++}`;

      files.set(fileId, {
        id: fileId,
        name: session.name,
        mimeType: session.mimeType,
        parents: session.parents,
        appProperties: session.appProperties,
        content,
        md5Checksum,
        sha256Checksum,
        trashed: false,
        createdTime: new Date().toISOString(),
      });

      return sendJson(res, 200, {
        id: fileId,
        size: String(content.byteLength),
        md5Checksum,
        sha256Checksum,
      });
    }

    if (method === "POST" && reqUrl.pathname === "/drive/v3/files") {
      const raw = await readBodyBuffer(req);
      const meta = JSON.parse(raw.toString("utf8")) as {
        name?: string;
        mimeType?: string;
        parents?: string[];
        appProperties?: Record<string, string>;
      };
      const id = `drive_folder_${nextId++}`;
      files.set(id, {
        id,
        name: meta.name ?? "untitled",
        mimeType: meta.mimeType ?? "application/vnd.google-apps.folder",
        parents: meta.parents ?? [],
        appProperties: meta.appProperties ?? {},
        content: Buffer.alloc(0),
        md5Checksum: "",
        sha256Checksum: "",
        trashed: false,
        createdTime: new Date().toISOString(),
      });
      return sendJson(res, 200, { id });
    }

    if (method === "GET" && reqUrl.pathname === "/drive/v3/files") {
      const q = reqUrl.searchParams.get("q") || "";
      const pageSize = Number(reqUrl.searchParams.get("pageSize") || "100");
      const pageToken = Number(reqUrl.searchParams.get("pageToken") || "0");
      const matched = [...files.values()].filter((f) => matchesQuery(f, q));
      matched.sort((a, b) => a.name.localeCompare(b.name));
      const slice = matched.slice(pageToken, pageToken + pageSize);
      const nextPageToken =
        pageToken + pageSize < matched.length ? String(pageToken + pageSize) : undefined;
      return sendJson(res, 200, {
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
      });
    }

    if (reqUrl.pathname.startsWith("/drive/v3/files/")) {
      const fileId = decodeURIComponent(reqUrl.pathname.slice("/drive/v3/files/".length));
      const file = files.get(fileId);
      if (method === "DELETE") {
        if (!file) {
          return sendJson(res, 404, { error: { code: 404, message: "Not found" } });
        }
        files.delete(fileId);
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === "GET") {
        if (!file || file.trashed) {
          return sendJson(res, 404, { error: { code: 404, message: "Not found" } });
        }
        if (reqUrl.searchParams.get("alt") === "media") {
          const rangeHdr = req.headers.range;
          if (rangeHdr) {
            const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr);
            if (!m) {
              res.writeHead(416);
              res.end();
              return;
            }
            const start = Number(m[1]);
            const end = Math.min(Number(m[2]), file.content.byteLength - 1);
            if (start > end || start >= file.content.byteLength) {
              res.writeHead(416);
              res.end();
              return;
            }
            const slice = file.content.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Length": String(slice.byteLength),
              "Content-Range": `bytes ${start}-${end}/${file.content.byteLength}`,
            });
            res.end(slice);
            return;
          }
          res.writeHead(200, { "Content-Length": String(file.content.byteLength) });
          res.end(file.content);
          return;
        }
        return sendJson(res, 200, {
          id: file.id,
          name: file.name,
          size: String(file.content.byteLength),
          md5Checksum: file.md5Checksum,
          sha256Checksum: file.sha256Checksum,
          trashed: file.trashed,
          createdTime: file.createdTime,
        });
      }
    }

    sendJson(res, 404, { error: `Unhandled route ${method} ${reqUrl.pathname}` });
  } catch (err) {
    sendJson(res, 500, { error: String(err) });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`mock-drive-server listening on http://127.0.0.1:${port}`);
});
