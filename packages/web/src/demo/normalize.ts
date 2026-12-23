import type { DemoData } from "./demo-data";

const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

/** A fixed id for the n-th trace or span: the recorder gives a sha256 of "reincarn8-demo/<kind>/<n>". */
export type FixedId = (kind: "trace" | "span", index: number, length: 32 | 16) => string;

/**
 * The recording made the same on every run, as text: trace and span ids
 * renumbered in a fixed order (oldest run first, then each run's spans as
 * the server listed them), every time shifted so the oldest run starts at
 * `start`, and the repository's path (in stack traces) replaced with
 * /reincarn8, in each of its spellings.
 */
export function normalizeRecording(
  data: DemoData,
  options: { start: number; repoRoot: string; fixedId: FixedId },
): string {
  const traceIds = [...data.traces].reverse().map((trace) => trace.traceId);
  const ids = new Map<string, string>();
  traceIds.forEach((traceId, index) => ids.set(traceId, options.fixedId("trace", index, 32)));
  let spanIndex = 0;
  for (const traceId of traceIds) {
    for (const spanId of Object.keys(data.spans[traceId] ?? {})) {
      if (!ids.has(spanId)) {
        ids.set(spanId, options.fixedId("span", spanIndex, 16));
        spanIndex += 1;
      }
    }
  }

  const earliest = Math.min(...data.traces.map((trace) => Date.parse(trace.startTime)));
  const shift = Number.isFinite(earliest) ? options.start - earliest : 0;

  let text = JSON.stringify(data);
  text = text.replace(/\b[0-9a-f]{32}\b|\b[0-9a-f]{16}\b/g, (id) => ids.get(id) ?? id);
  text = text.replace(ISO_TIME, (time) => new Date(Date.parse(time) + shift).toISOString());
  const forward = options.repoRoot.replace(/\\/g, "/");
  const spellings = [
    `file:///${forward.replace(/^\//, "")}`,
    forward,
    options.repoRoot,
    options.repoRoot.replace(/\\/g, "\\\\"),
  ];
  // Longest first: a file:// URL before the bare path it contains.
  for (const spelling of [...new Set(spellings)].sort((a, b) => b.length - a.length)) {
    text = text.split(spelling).join("/reincarn8");
  }
  return text;
}
