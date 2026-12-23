import type { FetchLike } from "../api/client";
import type { TraceSummary } from "../api/types";
import type { DemoData } from "./demo-data";

const DEFAULT_LIMIT = 50;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function notFound(message: string): Response {
  return json({ error: { code: "NOT_FOUND", message } }, 404);
}

/** The list as GET /v1/traces filters it: status, a name substring (any case), replays of one trace. */
function listTraces(data: DemoData, query: URLSearchParams): Response {
  const status = query.get("status");
  const q = query.get("q")?.trim().toLowerCase() ?? "";
  const replayOf = query.get("replayOf");
  const matching = data.traces.filter(
    (trace: TraceSummary) =>
      (status === null || trace.status === status) &&
      (q === "" || (trace.name ?? "").toLowerCase().includes(q)) &&
      (replayOf === null || trace.replayOf?.traceId === replayOf),
  );
  const limit = Math.max(1, Number(query.get("limit") ?? DEFAULT_LIMIT) || DEFAULT_LIMIT);
  // The demo's cursor is an offset: opaque to the viewer, as a server's is.
  const offset = Math.max(0, Number(query.get("cursor") ?? 0) || 0);
  const end = offset + limit;
  return json({ traces: matching.slice(offset, end), nextCursor: end < matching.length ? String(end) : null });
}

/**
 * A fetch that answers the viewer's GET requests from the recorded runs,
 * as the server would: the demo's API client is the normal one, given this.
 * `load` gives the data, once; a load that fails answers 503.
 */
export function createDemoFetch(load: () => Promise<DemoData>): FetchLike {
  let loading: Promise<DemoData> | null = null;
  return async (input) => {
    loading ??= load();
    let data: DemoData;
    try {
      data = await loading;
    } catch {
      loading = null;
      return json({ error: { code: "DEMO_DATA", message: "The demo's recorded runs could not be loaded." } }, 503);
    }
    const url = new URL(input);
    const path = url.pathname
      .split("/")
      .filter((part) => part !== "")
      .map(decodeURIComponent);
    if (path[0] !== "v1") {
      return notFound(`No ${url.pathname} in the demo.`);
    }
    if (path.length === 2 && path[1] === "traces") {
      return listTraces(data, url.searchParams);
    }
    if (path.length === 3 && path[1] === "traces") {
      const outline = data.outlines[path[2] as string];
      return outline === undefined ? notFound("Trace not found.") : json(outline);
    }
    if (path.length === 5 && path[1] === "traces" && path[3] === "spans") {
      const span = data.spans[path[2] as string]?.[path[4] as string];
      return span === undefined ? notFound("Span not found.") : json(span);
    }
    if (path.length === 2 && path[1] === "diff") {
      const base = url.searchParams.get("base");
      const head = url.searchParams.get("head");
      const diff = data.diffs.find((entry) => entry.base === base && entry.head === head);
      return diff === undefined
        ? notFound("The demo has recorded this diff only for the runs it links to.")
        : json(diff.body);
    }
    if (path.length === 2 && path[1] === "pricing") {
      return json(data.pricing);
    }
    return notFound(`No ${url.pathname} in the demo.`);
  };
}
