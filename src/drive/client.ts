import { EMPTY_MD5_HEX, EMPTY_SHA256_HEX } from "../util/crypto.js";
import { GoogleTokenProvider } from "./token.js";

export interface DriveBlobResult {
  id: string;
  size: number;
  md5Checksum: string;
  sha256Checksum: string;
}

export interface DriveFileMeta {
  id: string;
  name: string;
  size: number;
  md5Checksum: string;
  sha256Checksum: string;
  trashed: boolean;
  createdTime?: string;
}

export interface UploadBlobInput {
  blobId: string;
  body: ReadableStream<Uint8Array> | Uint8Array | null;
  contentLength?: number | null;
  parentFolderId?: string;
  name?: string;
  mimeType?: string;
  appProperties?: Record<string, string>;
}

export class DriveError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "DriveError";
  }
}

const MAX_RETRIES = 3;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

async function throwDriveHttpError(resp: Response, action: string): Promise<never> {
  const msg = await resp.text().catch(() => "");
  throw new DriveError(
    resp.status,
    `Drive ${action} failed (${resp.status}): ${msg.slice(0, 200)}`,
    isRetryableStatus(resp.status),
  );
}

function parseDriveMeta(raw: Record<string, unknown>): DriveFileMeta {
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!id) {
    throw new DriveError(502, "Drive API response missing file id", false);
  }
  const sizeNum =
    typeof raw.size === "number"
      ? raw.size
      : typeof raw.size === "string"
        ? Number(raw.size)
        : 0;
  if (!Number.isFinite(sizeNum) || sizeNum < 0) {
    throw new DriveError(502, `Invalid Drive file size: ${String(raw.size)}`, false);
  }
  const md5 =
    typeof raw.md5Checksum === "string" && raw.md5Checksum.length > 0
      ? raw.md5Checksum.toLowerCase()
      : sizeNum === 0
        ? EMPTY_MD5_HEX
        : "";
  const sha256 =
    typeof raw.sha256Checksum === "string" && raw.sha256Checksum.length > 0
      ? raw.sha256Checksum.toLowerCase()
      : sizeNum === 0
        ? EMPTY_SHA256_HEX
        : "";
  return {
    id,
    name: typeof raw.name === "string" ? raw.name : "",
    size: sizeNum,
    md5Checksum: md5,
    sha256Checksum: sha256,
    trashed: raw.trashed === true,
    createdTime: typeof raw.createdTime === "string" ? raw.createdTime : undefined,
  };
}

export class DriveClient {
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly tokenProvider: GoogleTokenProvider,
    private readonly rootFolderId: string,
    private readonly apiBase = "https://www.googleapis.com",
    sleep?: (ms: number) => Promise<void>,
  ) {
    this.sleep = sleep ?? defaultSleep;
  }

  private async fetchAuthed(
    url: string,
    init: RequestInit,
    opts?: { retryNonOk?: boolean },
  ): Promise<Response> {
    const retryNonOk = opts?.retryNonOk ?? true;
    let refreshedAfter401 = false;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      const token = await this.tokenProvider.getAccessToken();
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);

      let resp: Response;
      try {
        resp = await fetch(url, { ...init, headers });
      } catch (err) {
        if (!retryNonOk || attempt === MAX_RETRIES) {
          throw new DriveError(
            503,
            `Drive network error: ${err instanceof Error ? err.message : String(err)}`,
            true,
          );
        }
        await this.sleep(150 * Math.pow(2, attempt - 1));
        continue;
      }

      if (resp.status === 401 && !refreshedAfter401 && retryNonOk) {
        refreshedAfter401 = true;
        this.tokenProvider.invalidate();
        await resp.body?.cancel();
        continue;
      }

      if (!resp.ok && retryNonOk && isRetryableStatus(resp.status) && attempt < MAX_RETRIES) {
        const retryAfter = resp.headers.get("Retry-After");
        const delayMs =
          retryAfter && /^\d+$/.test(retryAfter)
            ? Math.min(Number(retryAfter) * 1000, 3000)
            : 150 * Math.pow(2, attempt - 1);
        await resp.body?.cancel();
        await this.sleep(delayMs);
        continue;
      }

      return resp;
    }

    throw new DriveError(503, "Drive request exhausted retries", true);
  }

  async uploadBlob(input: UploadBlobInput): Promise<DriveBlobResult> {
    const parentId = input.parentFolderId ?? this.rootFolderId;
    const fileName = input.name ?? `blob_${input.blobId}`;
    const mimeType = input.mimeType ?? "application/octet-stream";
    const appProperties = input.appProperties ?? { gds3_blob: input.blobId };

    const hasContentLength =
      typeof input.contentLength === "number" &&
      Number.isFinite(input.contentLength) &&
      input.contentLength >= 0;

    const initUrl = `${this.apiBase}/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,size,md5Checksum,sha256Checksum`;
    const initHeaders: Record<string, string> = {
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": mimeType,
    };
    if (hasContentLength) {
      initHeaders["X-Upload-Content-Length"] = String(input.contentLength);
    }

    const sessionResp = await this.fetchAuthed(initUrl, {
      method: "POST",
      headers: initHeaders,
      body: JSON.stringify({
        name: fileName,
        parents: [parentId],
        appProperties,
      }),
    });

    if (!sessionResp.ok) {
      await throwDriveHttpError(sessionResp, "resumable init");
    }

    const location = sessionResp.headers.get("Location");
    await sessionResp.body?.cancel();
    if (!location) {
      throw new DriveError(502, "Drive resumable init response missing Location header", false);
    }

    const uploadHeaders = new Headers();
    uploadHeaders.set("Content-Type", mimeType);
    if (hasContentLength) {
      uploadHeaders.set("Content-Length", String(input.contentLength));
    }

    // Body may be a one-shot ReadableStream, so Step 2 cannot be transparently retried.
    const body = input.body ?? new Uint8Array(0);
    const putInit: RequestInit & { duplex?: "half" } = {
      method: "PUT",
      headers: uploadHeaders,
      body,
    };
    if (body instanceof ReadableStream) {
      putInit.duplex = "half";
    }

    const uploadResp = await this.fetchAuthed(location, putInit, { retryNonOk: false });
    if (!uploadResp.ok) {
      await throwDriveHttpError(uploadResp, "resumable PUT");
    }

    const raw = (await uploadResp.json()) as Record<string, unknown>;
    const meta = parseDriveMeta(raw);
    if (!meta.md5Checksum || !meta.sha256Checksum) {
      throw new DriveError(
        502,
        "Drive upload response missing md5Checksum or sha256Checksum",
        false,
      );
    }
    return {
      id: meta.id,
      size: meta.size,
      md5Checksum: meta.md5Checksum,
      sha256Checksum: meta.sha256Checksum,
    };
  }

  async downloadRange(
    driveFileId: string,
    range?: { start: number; end: number },
    signal?: AbortSignal,
  ): Promise<Response> {
    const url = `${this.apiBase}/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media&supportsAllDrives=true`;
    const headers: Record<string, string> = {};
    if (range) {
      headers["Range"] = `bytes=${range.start}-${range.end}`;
    }

    const resp = await this.fetchAuthed(url, {
      method: "GET",
      headers,
      signal,
    });

    if (!resp.ok) {
      await throwDriveHttpError(resp, "download");
    }
    return resp;
  }

  async deleteFile(driveFileId: string): Promise<void> {
    const url = `${this.apiBase}/drive/v3/files/${encodeURIComponent(driveFileId)}?supportsAllDrives=true`;
    const resp = await this.fetchAuthed(url, { method: "DELETE" });
    if (resp.status === 404) {
      await resp.body?.cancel();
      return;
    }
    if (!resp.ok) {
      await throwDriveHttpError(resp, "delete");
    }
    await resp.body?.cancel();
  }

  async getFileMetadata(driveFileId: string): Promise<DriveFileMeta | null> {
    const url = `${this.apiBase}/drive/v3/files/${encodeURIComponent(driveFileId)}?supportsAllDrives=true&fields=id,name,size,md5Checksum,sha256Checksum,trashed,createdTime`;
    const resp = await this.fetchAuthed(url, { method: "GET" });
    if (resp.status === 404) {
      await resp.body?.cancel();
      return null;
    }
    if (!resp.ok) {
      await throwDriveHttpError(resp, "metadata");
    }
    const raw = (await resp.json()) as Record<string, unknown>;
    return parseDriveMeta(raw);
  }

  async listFiles(
    query: string,
    pageSize = 100,
    pageToken?: string,
    orderBy?: string,
  ): Promise<{ files: DriveFileMeta[]; nextPageToken?: string }> {
    const params = new URLSearchParams({
      q: query,
      pageSize: String(pageSize),
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
      fields: "nextPageToken,files(id,name,size,md5Checksum,sha256Checksum,trashed,createdTime)",
    });
    if (pageToken) {
      params.set("pageToken", pageToken);
    }
    if (orderBy) {
      params.set("orderBy", orderBy);
    }
    const url = `${this.apiBase}/drive/v3/files?${params.toString()}`;
    const resp = await this.fetchAuthed(url, { method: "GET" });
    if (!resp.ok) {
      await throwDriveHttpError(resp, "list");
    }
    const data = (await resp.json()) as {
      files?: Array<Record<string, unknown>>;
      nextPageToken?: string;
    };
    const files = (data.files ?? []).map(parseDriveMeta);
    return { files, nextPageToken: data.nextPageToken };
  }

  async ensureFolder(name: string, parentId = this.rootFolderId): Promise<string> {
    const escapedName = name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const q = `'${parentId}' in parents and name = '${escapedName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    const existing = await this.listFiles(q, 5);
    const first = existing.files[0];
    if (first) {
      return first.id;
    }

    const url = `${this.apiBase}/drive/v3/files?supportsAllDrives=true&fields=id`;
    const resp = await this.fetchAuthed(url, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({
        name,
        mimeType: "application/vnd.google-apps.folder",
        parents: [parentId],
      }),
    });
    if (!resp.ok) {
      await throwDriveHttpError(resp, "create folder");
    }
    const data = (await resp.json()) as { id?: string };
    if (!data.id) {
      throw new DriveError(502, "Drive create folder response missing id", false);
    }
    return data.id;
  }
}
