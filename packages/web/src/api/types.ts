/**
 * The query API's wire types, as docs/INGESTION_API.md defines them.
 * Kept here rather than imported from the server so the web bundle has no
 * build-time link to server code.
 */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export const SPAN_KINDS = ["agent", "llm", "tool", "retrieval", "function"] as const;
export type SpanKind = (typeof SPAN_KINDS)[number];
export type SpanStatus = "ok" | "error";

export interface SpanError {
  type?: string;
  message: string;
  stack?: string;
  status?: number;
}

/**
 * Where a cost came from: sent with the span ("reported"), or worked out by
 * the server from the model's list prices ("estimated"). A total that
 * counts any estimate is "estimated". Servers from before cost estimates
 * leave the field out: read that as reported.
 */
export type CostSource = "reported" | "estimated";

/** GET /v1/pricing: whether the server estimates costs, and from which prices. */
export interface PricingInfo {
  estimating: boolean;
  /** When the built-in list prices were checked, YYYY-MM-DD. */
  tableDate: string;
  /** The date of the server's own prices file (REINCARN8_PRICES_FILE), if it has one. */
  overridesTableDate: string | null;
}

/**
 * Where a replay came from: the trace it replays and the span it replayed
 * from. spanId is null for a full replay, which has no replay point: every
 * recorded call is served.
 */
export interface ReplayOf {
  traceId: string;
  spanId: string | null;
}

/** Whether a run was good, as people and programs say it: one that ended without an error can still be wrong. */
export type RunScore = "good" | "bad";

// GET /v1/traces/:traceId/scores

/** One thing that someone, or some code, says about a run. A run has one of each name. */
export interface Score {
  name: string;
  good: boolean;
  value: number | null;
  note: string | null;
  /** Who gave it in the viewer; null for one sent with an API key, and once that account is deleted. */
  by: string | null;
  at: string;
}

export interface TraceSummary {
  traceId: string;
  name: string | null;
  rootSpanId: string | null;
  status: SpanStatus;
  startTime: string;
  endTime: string;
  durationMs: number;
  spanCount: number;
  errorCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  costSource?: CostSource | null;
  /** Spans of kind "llm". Absent from a server before these counts. */
  llmSpanCount?: number;
  /** LLM calls with token counts and no cost, which costUsd leaves out. */
  unpricedLlmSpanCount?: number;
  /** The most common costNote among those; null when none has one. */
  unpricedCostNote?: string | null;
  updatedAt: string;
  /** Set when the trace is a replay recorded by the SDK's r8.replay. */
  replayOf: ReplayOf | null;
  /** What its scores come to; null without any. Absent from a server before them. */
  score?: RunScore | null;
  /** In a search inside the runs. */
  match?: TraceMatch;
}

/** Where a run has the text that was searched for: of its steps that have it, the one that ended first. */
export interface TraceMatch {
  spanId: string;
  name: string;
  kind: SpanKind;
  in: "name" | "input" | "output" | "error" | "model" | "attributes";
  /** What it says there, in one line. */
  text: string;
}

export interface TracePage {
  traces: TraceSummary[];
  nextCursor: string | null;
  /**
   * Of a search inside the runs that stopped to answer in time: the start of
   * the last one it looked at. It goes on from there with nextCursor.
   */
  searchedBackTo?: string | null;
}

/** The fields every span has, with or without payloads. */
export interface SpanBase {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  startTime: string;
  endTime: string;
  sequence: number | null;
  error: SpanError | null;
  model: string | null;
  provider: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  costSource?: CostSource | null;
  /**
   * Why an LLM span with token counts has no estimate: one of COST_NOTES,
   * or a code a newer server added. Absent from a server before cost notes.
   */
  costNote?: string | null;
  durationMs: number;
  /**
   * The span's tokens (cost) include usage reported below it, so the
   * trace's totals leave them out. Absent from a server before these flags.
   */
  tokensIncludeChildren?: boolean;
  costIncludesChildren?: boolean;
}

/** A span from GET /v1/traces/:traceId?payloads=false. */
export interface SpanOutlineNode extends SpanBase {
  hasInput: boolean;
  hasOutput: boolean;
  payloadBytes: number;
  /**
   * The span's reincarn8.replay.mode attribute: "cached", "live" or
   * "blocked" in a replay, any other value as its JSON text, null without
   * one. Absent from a server before it.
   */
  replayMode?: string | null;
  /**
   * Why a replay could not serve this span's recorded result, so that the
   * SDK refuses one that needs it; null when it could. Set for spans of
   * every kind. Absent from a server before it.
   */
  unservable?: string | null;
  children: SpanOutlineNode[];
}

export type SignalKind =
  | "repeated_tool_call"
  | "repeated_llm_call"
  | "provider_error"
  | "turn_limit"
  | "malformed_tool_arguments";

/** A rule-based failure flag (docs/INGESTION_API.md, "Failure signals"). */
export interface Signal {
  /** One of SignalKind, or a kind added by a newer server. */
  kind: SignalKind | (string & {});
  /** The span to look at first, then the others it is about. */
  spanIds: string[];
  message: string;
}

export interface TraceOutline {
  trace: TraceSummary;
  spans: SpanOutlineNode[];
  orphans: SpanOutlineNode[];
  /** Absent from a server before failure signals. */
  signals?: Signal[];
  /**
   * Where the run failed, past failed calls it recovered from
   * (docs/INGESTION_API.md, "Failure point"); null when it did not fail.
   * Absent from a server before the failure point.
   */
  failureSpanId?: string | null;
  /** The failed spans the run recovered from. Absent from a server before the failure point. */
  recoveredSpanIds?: string[];
}

/**
 * A span from GET /v1/traces/:traceId/spans/:spanId. `input` and `output`
 * are absent when not recorded; check them with `in`, not truthiness.
 */
export interface SpanDetail extends SpanBase {
  input?: JsonValue;
  output?: JsonValue;
  attributes: JsonObject;
  /**
   * How an estimated cost was made (docs/COSTS.md): null when the server's
   * prices no longer give it (costBreakdownNote "prices_changed"). Absent
   * for every other span, and from a server before breakdowns.
   */
  costBreakdown?: CostBreakdown | null;
  costBreakdownNote?: string;
}

/** One part of an estimate: tokens × USD per million tokens. */
export interface CostLine {
  /** "input" (uncached), "cache_read", "cache_write" or "output"; a newer server may add others. */
  part: string;
  /** For cache writes split by lifetime ("5m", "1h"); null otherwise. */
  lifetime: string | null;
  tokens: number;
  usdPerMillion: number;
  /** Not rounded: only the estimate is. */
  usd: number;
}

export interface CostBreakdown {
  costUsd: number;
  /** The price entry as matched. */
  provider: string;
  model: string;
  /** The tier or speed priced at ("priority", "fast"); null for standard prices. */
  tier: string | null;
  /** The long-context threshold whose prices were applied; null when they were not. */
  longContextFromInputTokens: number | null;
  /** Where the prices come from: a URL for the built-in ones, any text in a prices file. */
  source: string | null;
  verifiedOn: string | null;
  lines: CostLine[];
}

export interface ListTracesParams {
  limit?: number;
  cursor?: string | null;
  status?: SpanStatus | null;
  q?: string | null;
  /** Only replays of this trace. */
  replayOf?: string | null;
  /** Only those that started at this time or later, and before that one. */
  from?: string | null;
  to?: string | null;
  /** Only those with this text in one of their steps. */
  contains?: string | null;
  /** Only those that are so by their scores, or those without any. */
  score?: RunScore | "none" | null;
}

// GET /v1/trends?from=&to=&by=&timeZone=&name=

export type TrendsBy = "hour" | "day";

export interface TrendsParams {
  from: string;
  /** Null: until now. */
  to: string | null;
  by: TrendsBy;
  /** Whose hours and days, such as Asia/Kolkata. */
  timeZone: string;
  /** Only runs with this name. */
  name: string | null;
}

export interface RunNumbers {
  runs: number;
  failed: number;
  /** By their scores. The rest have none. Absent from a server before scores. */
  good?: number;
  bad?: number;
  costUsd: number | null;
  /** Runs with token counts and no cost, which costUsd leaves out. */
  runsWithoutCost: number;
  inputTokens: number | null;
  outputTokens: number | null;
  medianMs: number | null;
  /** 95 of 100 runs took this long or less. */
  p95Ms: number | null;
}

export interface Trends {
  total: RunNumbers;
  /** Of the same length of time, right before. */
  before: RunNumbers;
  /** Those hours or days that have a run, oldest first. */
  buckets: Array<RunNumbers & { start: string }>;
  /** The names with the most runs, whichever name was asked for. */
  names: Array<RunNumbers & { name: string | null }>;
  nameCount: number;
  /** Replays in that time, which none of the numbers count. */
  replays: number;
}

// GET /v1/test-runs, and one of them

/** How the cassette tests of one CI job went. */
export interface TestRunSummary {
  id: string;
  createdAt: string;
  branch: string | null;
  commit: string | null;
  title: string | null;
  /** Of the CI job. */
  url: string | null;
  passed: number;
  failed: number;
}

export interface TestRunPage {
  testRuns: TestRunSummary[];
  more: boolean;
}

export interface TestResult {
  name: string;
  status: "passed" | "failed" | "recorded";
  durationMs: number | null;
  calls: { cached: number; live: number; blocked: number } | null;
  divergenceCount: number | null;
  failure: string | null;
}

export interface TestRun extends TestRunSummary {
  /** Those that failed first. */
  tests: TestResult[];
  /** The run before it on its branch, or else in the project, and which tests failed there. */
  previous: { id: string; createdAt: string; branch: string | null; commit: string | null; failed: string[] } | null;
}

// GET /v1/diff?base=&head=

export type DiffRelation = "replay" | "unrelated";
/** not_run: in a replay, a recorded span the run stopped before (a server before it never sends it). */
export type DiffState = "same" | "changed" | "added" | "removed" | "cached" | "skipped" | "not_run";
export type DiffChange = "name" | "status" | "error" | "input" | "output" | "model";

/** One side of a diff row: a span without payloads. */
export interface SpanBrief {
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  startTime: string;
  endTime: string;
  durationMs: number;
  sequence: number | null;
  error: { type: string | null; message: string | null } | null;
  model: string | null;
  provider: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  costSource?: CostSource | null;
  hasInput: boolean;
  hasOutput: boolean;
  replayMode: string | null;
  /** As on SpanBase. */
  tokensIncludeChildren?: boolean;
  costIncludesChildren?: boolean;
}

export interface DiffNumbers {
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  costSource?: CostSource | null;
}

/** How much a divergence matters (docs/INGESTION_API.md, GET /v1/diff). */
export type DivergenceClass = "status" | "path" | "arguments" | "wording";

export interface DiffRow {
  key: string;
  depth: number;
  base: SpanBrief | null;
  head: SpanBrief | null;
  state: DiffState;
  changes: DiffChange[];
  /** Absent from a server before divergence classes. */
  divergence?: DivergenceClass | null;
  deltas: DiffNumbers;
}

export interface TraceDiff {
  relation: DiffRelation;
  base: TraceSummary;
  head: TraceSummary;
  summary: {
    /** A server before not_run has no not_run count: read it as 0. */
    counts: Record<DiffState, number>;
    totals: { base: DiffNumbers; head: DiffNumbers; delta: DiffNumbers };
    saved: DiffNumbers | null;
    firstDivergence: string | null;
    /** Absent from a server before divergence classes, as is the next field. */
    divergences?: Record<DivergenceClass, number>;
    firstNonWordingDivergence?: string | null;
  };
  rows: DiffRow[];
}
