import type { TraceSummary } from "../api/types";

/**
 * The recorded runs the demo serves, as a real server answered them
 * (scripts/record-demo.ts writes this, with ids and times made fixed). The
 * bodies stay as recorded: the API client checks them as it checks a
 * server's answers.
 */
export interface DemoData {
  version: 1;
  /** GET /v1/traces, newest first, every page. */
  traces: TraceSummary[];
  /** GET /v1/traces/:id?payloads=false, by trace id. */
  outlines: Record<string, unknown>;
  /** GET /v1/traces/:id/spans/:spanId, by trace id, then span id. */
  spans: Record<string, Record<string, unknown>>;
  /** GET /v1/traces/:id/scores, for the runs that have some. */
  scores?: Record<string, unknown>;
  /** GET /v1/diff?base=&head=, for the pairs the demo links to. */
  diffs: Array<{ base: string; head: string; body: unknown }>;
  /** GET /v1/pricing. */
  pricing: unknown;
}

export function isDemoData(value: unknown): value is DemoData {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const data = value as Partial<Record<keyof DemoData, unknown>>;
  return (
    data.version === 1 &&
    Array.isArray(data.traces) &&
    typeof data.outlines === "object" &&
    data.outlines !== null &&
    typeof data.spans === "object" &&
    data.spans !== null &&
    Array.isArray(data.diffs)
  );
}
