export interface AwsChunkedDecodeResult {
  readable: ReadableStream<Uint8Array>;
  trailers: Promise<Record<string, string>>;
}

export function isAwsChunked(request: Request): boolean {
  const sha = request.headers.get("x-amz-content-sha256") ?? "";
  if (sha.startsWith("STREAMING-")) {
    return true;
  }
  const enc = request.headers.get("content-encoding") ?? "";
  return enc
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .includes("aws-chunked");
}

export function stripAwsChunkedEncoding(contentEncoding: string | null): string | null {
  if (!contentEncoding) {
    return null;
  }
  const remaining = contentEncoding
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.toLowerCase() !== "aws-chunked");
  return remaining.length > 0 ? remaining.join(", ") : null;
}

const enum State {
  CHUNK_HEADER = 0,
  CHUNK_DATA = 1,
  CHUNK_DATA_CR = 2,
  CHUNK_DATA_LF = 3,
  TRAILERS = 4,
  DONE = 5,
}

export function createAwsChunkedDecoder(
  input: ReadableStream<Uint8Array>,
): AwsChunkedDecodeResult {
  let resolveTrailers!: (t: Record<string, string>) => void;
  let rejectTrailers!: (err: unknown) => void;
  const trailersPromise = new Promise<Record<string, string>>((res, rej) => {
    resolveTrailers = res;
    rejectTrailers = rej;
  });

  const decoder = new TextDecoder();
  let state = State.CHUNK_HEADER;
  let lineBytes: number[] = [];
  let chunkRemaining = 0;
  const trailers: Record<string, string> = {};
  let settled = false;

  const finish = (err?: unknown) => {
    if (settled) return;
    settled = true;
    if (err !== undefined) {
      rejectTrailers(err);
    } else {
      resolveTrailers(trailers);
    }
  };

  const fail = (msg: string): never => {
    const err = new Error(msg);
    finish(err);
    throw err;
  };

  const transformer = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let i = 0;
      while (i < chunk.length) {
        if (state === State.CHUNK_DATA) {
          const take = Math.min(chunkRemaining, chunk.length - i);
          if (take > 0) {
            controller.enqueue(chunk.subarray(i, i + take));
            i += take;
            chunkRemaining -= take;
          }
          if (chunkRemaining === 0) {
            state = State.CHUNK_DATA_CR;
          }
          continue;
        }

        const byte = chunk[i++]!;

        if (state === State.CHUNK_DATA_CR) {
          if (byte === 0x0d) {
            state = State.CHUNK_DATA_LF;
            continue;
          }
          if (byte === 0x0a) {
            state = State.CHUNK_HEADER;
            continue;
          }
          fail("Malformed aws-chunked framing: expected CRLF after chunk data");
        }

        if (state === State.CHUNK_DATA_LF) {
          if (byte !== 0x0a) {
            fail("Malformed aws-chunked framing: expected LF after CR");
          }
          state = State.CHUNK_HEADER;
          continue;
        }

        if (state === State.CHUNK_HEADER || state === State.TRAILERS) {
          if (byte === 0x0a) {
            if (lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0d) {
              lineBytes.pop();
            }
            const line = decoder.decode(new Uint8Array(lineBytes));
            lineBytes = [];

            if (state === State.CHUNK_HEADER) {
              const semi = line.indexOf(";");
              const hexLen = (semi === -1 ? line : line.slice(0, semi)).trim();
              if (!/^[0-9a-fA-F]+$/.test(hexLen)) {
                fail(`Malformed aws-chunked header: ${line}`);
              }
              const len = Number.parseInt(hexLen, 16);
              if (!Number.isSafeInteger(len) || len < 0) {
                fail(`Invalid aws-chunked length: ${hexLen}`);
              }
              if (len === 0) {
                state = State.TRAILERS;
              } else {
                chunkRemaining = len;
                state = State.CHUNK_DATA;
              }
            } else {
              // Trailers section ends with an empty line.
              if (line === "") {
                state = State.DONE;
                finish();
              } else {
                const colon = line.indexOf(":");
                if (colon !== -1) {
                  const k = line.slice(0, colon).trim().toLowerCase();
                  const v = line.slice(colon + 1).trim();
                  trailers[k] = v;
                }
              }
            }
          } else {
            if (lineBytes.length >= 8192) {
              fail("aws-chunked header/trailer line exceeded 8 KiB");
            }
            lineBytes.push(byte);
          }
          continue;
        }

        if (state === State.DONE) {
          break;
        }
      }
    },
    flush() {
      if (state === State.TRAILERS && lineBytes.length === 0) {
        state = State.DONE;
        finish();
        return;
      }
      if (state !== State.DONE) {
        fail("Truncated aws-chunked stream");
      }
      finish();
    },
  });

  const readable = input.pipeThrough(transformer);
  return {
    readable,
    trailers: trailersPromise,
  };
}
