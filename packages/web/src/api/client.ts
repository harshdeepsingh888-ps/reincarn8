import type {
  ListTracesParams,
  PricingInfo,
  Score,
  SpanDetail,
  TestRun,
  TestRunPage,
  TraceDiff,
  TraceOutline,
  TracePage,
  Trends,
  TrendsParams,
} from "./types";

/**
 * What went wrong, in the terms a screen needs to explain it:
 * - unauthorized: the key was rejected (HTTP 401), for example revoked, or
 *   the person's session ended;
 * - not_found: HTTP 404;
 * - network: no HTTP response at all (server down, wrong host, CORS);
 * - http: any other non-2xx status;
 * - invalid_response: a 2xx that is not the JSON this API returns, which
 *   usually means the URL points at something other than Reincarn8.
 */
export type ApiErrorKind = "unauthorized" | "not_found" | "network" | "http" | "invalid_response";

/**
 * Messages are built from the status and the server's own error message
 * only. They never contain the API key, the request or its headers.
 */
export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number | null;

  constructor(kind: ApiErrorKind, message: string, status: number | null = null) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
  }
}

export function isApiError(error: unknown, kind?: ApiErrorKind): error is ApiError {
  return error instanceof ApiError && (kind === undefined || error.kind === kind);
}

interface ServerConnection {
  /** Origin plus optional path prefix, without a trailing slash. */
  baseUrl: string;
}

/** Reads the project of an API key, from any server that allows it. */
export interface KeyConnection extends ServerConnection {
  apiKey: string;
}

/** Reads a project as the person signed in to the server this page is from. Their cookie says who. */
export interface SessionConnection extends ServerConnection {
  projectId: string;
}

export type Connection = KeyConnection | SessionConnection;

export interface ApiClient {
  readonly baseUrl: string;
  /** What the answers belong to, for the cache: the server, and the project where a person can change it. */
  readonly scope: string;
  listTraces(params: ListTracesParams, signal?: AbortSignal): Promise<TracePage>;
  getTraceOutline(traceId: string, signal?: AbortSignal): Promise<TraceOutline>;
  getSpan(traceId: string, spanId: string, signal?: AbortSignal): Promise<SpanDetail>;
  getScores(traceId: string, signal?: AbortSignal): Promise<Score[]>;
  getDiff(baseTraceId: string, headTraceId: string, signal?: AbortSignal): Promise<TraceDiff>;
  getTrends(params: TrendsParams, signal?: AbortSignal): Promise<Trends>;
  /** The newest first; with `before`, those older than that one. */
  listTestRuns(before: string | null, signal?: AbortSignal): Promise<TestRunPage>;
  getTestRun(id: string, signal?: AbortSignal): Promise<TestRun>;
  getPricing(signal?: AbortSignal): Promise<PricingInfo>;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * An http(s) URL without query or fragment, with trailing slashes removed,
 * or null if `input` is not one.
 */
export function normalizeBaseUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.search || url.hash) {
    return null;
  }
  if (url.username || url.password) {
    return null;
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

const MAX_SERVER_MESSAGE_LENGTH = 300;

/** An error status that came without the server's own words. Its host answers 502, 503 or 504 while it starts. */
export function statusProblem(status: number): string {
  const starting = status === 502 || status === 503 || status === 504;
  return `The server answered HTTP ${status}${starting ? ": it may still be starting, so try again in a minute." : "."}`;
}

/** The `error.message` of the API's error body, if the body is one. */
function serverMessage(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("error" in body)) {
    return null;
  }
  const error = (body as { error: unknown }).error;
  if (typeof error !== "object" || error === null || !("message" in error)) {
    return null;
  }
  const message = (error as { message: unknown }).message;
  return typeof message === "string" ? message.slice(0, MAX_SERVER_MESSAGE_LENGTH) : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTracePage(value: unknown): value is TracePage {
  return (
    isObject(value) &&
    Array.isArray(value.traces) &&
    (value.nextCursor === null || typeof value.nextCursor === "string")
  );
}

function isTrends(value: unknown): value is Trends {
  return isObject(value) && isObject(value.total) && isObject(value.before) && Array.isArray(value.buckets) && Array.isArray(value.names);
}

function isTestRunPage(value: unknown): value is TestRunPage {
  return isObject(value) && Array.isArray(value.testRuns) && typeof value.more === "boolean";
}

function isTestRun(value: unknown): value is TestRun {
  return isObject(value) && Array.isArray(value.tests) && typeof value.failed === "number";
}

function isTraceOutline(value: unknown): value is TraceOutline {
  return (
    isObject(value) &&
    isObject(value.trace) &&
    Array.isArray(value.spans) &&
    Array.isArray(value.orphans)
  );
}

function isTraceDiff(value: unknown): value is TraceDiff {
  return (
    isObject(value) &&
    (value.relation === "replay" || value.relation === "unrelated") &&
    isObject(value.base) &&
    isObject(value.head) &&
    isObject(value.summary) &&
    Array.isArray(value.rows)
  );
}

export function isScore(value: unknown): value is Score {
  return (
    isObject(value) &&
    typeof value.name === "string" &&
    typeof value.good === "boolean" &&
    (value.value === null || typeof value.value === "number") &&
    (value.note === null || typeof value.note === "string") &&
    (value.by === null || typeof value.by === "string") &&
    typeof value.at === "string"
  );
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isPricingInfo(value: unknown): value is PricingInfo {
  return (
    isObject(value) &&
    typeof value.estimating === "boolean" &&
    typeof value.tableDate === "string" &&
    DATE.test(value.tableDate) &&
    (value.overridesTableDate === null ||
      (typeof value.overridesTableDate === "string" && DATE.test(value.overridesTableDate)))
  );
}

function hasSpan(value: unknown): value is { span: SpanDetail } {
  return isObject(value) && isObject(value.span) && typeof value.span.spanId === "string";
}

interface Reader extends ServerConnection {
  /** Who reads: a key, or a person's project. None for a shared link. */
  headers: Record<string, string>;
  credentials: RequestCredentials;
  /** What a 401 means here. */
  unauthorized: string;
  fetchImpl: FetchLike | undefined;
}

/** Asks one server, and says in an ApiError's words what went wrong. */
function createReader({ baseUrl, headers, credentials, unauthorized, fetchImpl = (input, init) => fetch(input, init) }: Reader) {
  async function getJson(path: string, signal: AbortSignal | undefined): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: "GET",
        // The key travels in this header only: never in the URL, where it
        // would end up in logs and history.
        headers: { Accept: "application/json", ...headers },
        credentials,
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      throw new ApiError("network", `Could not reach the Reincarn8 server at ${baseUrl}.`);
    }

    let body: unknown = null;
    let parsed = false;
    try {
      body = await response.json();
      parsed = true;
    } catch {
      // Not JSON; handled below.
    }

    const message = serverMessage(body);
    if (response.status === 401) {
      throw new ApiError("unauthorized", unauthorized, 401);
    }
    if (response.status === 404) {
      throw new ApiError("not_found", message ?? "Not found.", 404);
    }
    if (!response.ok) {
      throw new ApiError(
        "http",
        message ? `The server answered HTTP ${response.status}: ${message}` : statusProblem(response.status),
        response.status,
      );
    }
    if (!parsed) {
      throw new ApiError(
        "invalid_response",
        `The server at ${baseUrl} did not answer with JSON. Is this a Reincarn8 server?`,
        response.status,
      );
    }
    return body;
  }

  function invalid(): ApiError {
    return new ApiError(
      "invalid_response",
      `The server at ${baseUrl} did not answer like a Reincarn8 server.`,
    );
  }

  return {
    getJson,
    invalid,
    async outline(path: string, signal: AbortSignal | undefined): Promise<TraceOutline> {
      const body = await getJson(path, signal);
      if (!isTraceOutline(body)) {
        throw invalid();
      }
      return body;
    },
    async span(path: string, signal: AbortSignal | undefined): Promise<SpanDetail> {
      const body = await getJson(path, signal);
      if (!hasSpan(body)) {
        throw invalid();
      }
      return body.span;
    },
  };
}

export function createApiClient(connection: Connection, fetchImpl?: FetchLike): ApiClient {
  const { baseUrl } = connection;
  const signedIn = "projectId" in connection;
  const { getJson, invalid, outline, span } = createReader({
    baseUrl,
    headers: signedIn ? { "X-Reincarn8-Project": connection.projectId } : { Authorization: `Bearer ${connection.apiKey}` },
    credentials: signedIn ? "same-origin" : "omit",
    unauthorized: signedIn ? "You were signed out." : "The server rejected the API key.",
    fetchImpl,
  });

  return {
    baseUrl,
    scope: signedIn ? `${baseUrl} ${connection.projectId}` : baseUrl,

    async listTraces({ limit, cursor, status, q, replayOf, from, to, contains, score }, signal) {
      const query = new URLSearchParams();
      if (limit !== undefined) query.set("limit", String(limit));
      if (cursor) query.set("cursor", cursor);
      if (status) query.set("status", status);
      if (q && q.trim() !== "") query.set("q", q.trim());
      if (replayOf) query.set("replayOf", replayOf);
      if (from) query.set("from", from);
      if (to) query.set("to", to);
      if (contains && contains.trim() !== "") query.set("contains", contains.trim());
      if (score) query.set("score", score);
      const search = query.toString();

      const body = await getJson(`/v1/traces${search ? `?${search}` : ""}`, signal);
      if (!isTracePage(body)) {
        throw invalid();
      }
      // A server before this search leaves the text out, and answers with every run.
      if (query.has("contains") && body.traces.some(({ match }) => match === undefined)) {
        throw new ApiError("invalid_response", "This server is too old to search inside the runs. Search their names, or update it.");
      }
      // As one before scores does with what they should be.
      if (score && body.traces.some((trace) => (trace.score === undefined ? null : (trace.score ?? "none")) !== score)) {
        throw new ApiError("invalid_response", "This server is too old to know which runs are good or bad. Update it.");
      }
      return body;
    },

    getTraceOutline: (traceId, signal) => outline(`/v1/traces/${encodeURIComponent(traceId)}?payloads=false`, signal),

    getSpan: (traceId, spanId, signal) =>
      span(`/v1/traces/${encodeURIComponent(traceId)}/spans/${encodeURIComponent(spanId)}`, signal),

    async getScores(traceId, signal) {
      const body = await getJson(`/v1/traces/${encodeURIComponent(traceId)}/scores`, signal);
      if (!isObject(body) || !Array.isArray(body.scores) || !body.scores.every(isScore)) {
        throw invalid();
      }
      return body.scores;
    },

    async getDiff(baseTraceId, headTraceId, signal) {
      const query = new URLSearchParams({ base: baseTraceId, head: headTraceId });
      const body = await getJson(`/v1/diff?${query.toString()}`, signal);
      if (!isTraceDiff(body)) {
        throw invalid();
      }
      return body;
    },

    async getTrends({ from, to, by, timeZone, name }, signal) {
      const query = new URLSearchParams({ from, by, timeZone });
      if (to !== null) query.set("to", to);
      if (name !== null) query.set("name", name);
      const body = await getJson(`/v1/trends?${query.toString()}`, signal).catch((error: unknown) => {
        throw isApiError(error, "not_found") ? new ApiError("invalid_response", "This server is too old to count its runs over time. Update it.") : error;
      });
      if (!isTrends(body)) {
        throw invalid();
      }
      return body;
    },

    async listTestRuns(before, signal) {
      const body = await getJson(`/v1/test-runs?limit=50${before === null ? "" : `&before=${encodeURIComponent(before)}`}`, signal).catch((error: unknown) => {
        throw isApiError(error, "not_found") ? new ApiError("invalid_response", "This server is too old to keep test runs. Update it.") : error;
      });
      if (!isTestRunPage(body)) {
        throw invalid();
      }
      return body;
    },

    async getTestRun(id, signal) {
      const body = await getJson(`/v1/test-runs/${encodeURIComponent(id)}`, signal);
      if (!isTestRun(body)) {
        throw invalid();
      }
      return body;
    },

    async getPricing(signal) {
      const body = await getJson("/v1/pricing", signal);
      if (!isPricingInfo(body)) {
        throw invalid();
      }
      return body;
    },
  };
}

/**
 * Reads the run that a shared link shows, from this page's server, as anyone
 * who has the link: whatever run it is asked for, it answers with that one.
 */
export function createSharedRunClient(baseUrl: string, token: string, fetchImpl?: FetchLike): ApiClient {
  const { outline, span } = createReader({ baseUrl, headers: {}, credentials: "omit", unauthorized: "Sign in first.", fetchImpl });
  const path = `/api/shared/${encodeURIComponent(token)}`;
  const notShared = () => Promise.reject(new ApiError("not_found", "A shared link shows one run and nothing else.", 404));
  return {
    baseUrl,
    scope: `${baseUrl} shared ${token}`,
    getTraceOutline: (_traceId, signal) => outline(path, signal),
    getSpan: (_traceId, spanId, signal) => span(`${path}/spans/${encodeURIComponent(spanId)}`, signal),
    listTraces: notShared,
    getScores: notShared,
    getDiff: notShared,
    getTrends: notShared,
    listTestRuns: notShared,
    getTestRun: notShared,
    getPricing: notShared,
  };
}
