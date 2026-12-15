export type ParsedRange =
  | { kind: "none" }
  | { kind: "single"; start: number; end: number }
  | { kind: "unsatisfiable" };

export function parseRangeHeader(header: string | null, totalSize: number): ParsedRange {
  if (!header) {
    return { kind: "none" };
  }
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) {
    return { kind: "none" };
  }
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) {
    // Multi-range requests are ignored per S3 behavior (returns full object 200 OK).
    return { kind: "none" };
  }
  if (totalSize === 0) {
    return { kind: "unsatisfiable" };
  }

  const dash = spec.indexOf("-");
  if (dash === -1) {
    return { kind: "none" };
  }

  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();

  if (startStr === "") {
    if (!/^\d+$/.test(endStr)) {
      return { kind: "none" };
    }
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, totalSize - suffix);
    return { kind: "single", start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(startStr)) {
    return { kind: "none" };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start >= totalSize) {
    return { kind: "unsatisfiable" };
  }

  if (endStr === "") {
    return { kind: "single", start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(endStr)) {
    return { kind: "none" };
  }
  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return { kind: "unsatisfiable" };
  }

  return {
    kind: "single",
    start,
    end: Math.min(rawEnd, totalSize - 1),
  };
}
