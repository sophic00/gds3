import { S3Client } from "@aws-sdk/client-s3";
import { SELF } from "cloudflare:test";

interface SdkHttpRequest {
  protocol: string;
  hostname: string;
  port?: number;
  method: string;
  path: string;
  query?: Record<string, string | Array<string> | null | undefined>;
  headers: Record<string, string | Array<string> | undefined>;
  body?: unknown;
}

export function createWorkerS3Client(region = "us-east-1"): S3Client {
  return new S3Client({
    region,
    endpoint: "https://gds3.local",
    forcePathStyle: true,
    credentials: {
      accessKeyId: "testaccess",
      secretAccessKey: "testsecret1234567890",
    },
    requestHandler: {
      async handle(httpRequest: SdkHttpRequest) {
        const queryEntries = Object.entries(httpRequest.query ?? {}).flatMap(([k, v]) => {
          if (v === undefined || v === null) return [];
          if (Array.isArray(v)) return v.map((item) => [k, item] as const);
          return [[k, String(v)] as const];
        });
        const qs =
          queryEntries.length > 0
            ? `?${queryEntries
                .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
                .join("&")}`
            : "";
        const url = `${httpRequest.protocol}//${httpRequest.hostname}${httpRequest.port ? `:${httpRequest.port}` : ""}${httpRequest.path}${qs}`;
        const headers = new Headers();
        for (const [k, v] of Object.entries(httpRequest.headers)) {
          if (v !== undefined) {
            headers.set(k, Array.isArray(v) ? v.join(",") : String(v));
          }
        }
        const method = httpRequest.method.toUpperCase();
        const body =
          method === "GET" || method === "HEAD" ? undefined : httpRequest.body;

        const resp = await SELF.fetch(url, {
          method,
          headers,
          body: body as BodyInit | undefined,
        });

        const respHeaders: Record<string, string> = {};
        resp.headers.forEach((val, key) => {
          respHeaders[key.toLowerCase()] = val;
        });

        return {
          response: {
            statusCode: resp.status,
            headers: respHeaders,
            body: resp.body ?? undefined,
          },
        };
      },
    },
  });
}
