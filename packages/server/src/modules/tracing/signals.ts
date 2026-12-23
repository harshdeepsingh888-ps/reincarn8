/**
 * Failure signals: cheap, rule-based flags on a trace, with no LLM, so a
 * reader can find the traces and spans worth reading. Each rule is
 * conservative: a normal run, retries included, raises nothing.
 *
 * Grounding: MAST (Cemri et al., "Why Do Multi-Agent LLM Systems Fail?",
 * NeurIPS 2025, 1,642 traces) found step repetition in 15.7% of failures
 * and not knowing when to stop in 12.4%; provider failures (rate limits,
 * outages, content filters) look like agent failures unless told apart.
 *
 * Pure: the spans come in, the signals go out. Both GET /v1/traces/:traceId
 * forms compute them, from the full spans (payloads=true) or from the
 * outline with a few facts read alongside it (see SignalFacts).
 */
import type { JsonValue } from "../../shared/json";
import { terminalFailures } from "./failure-point";
import type { SpanError, SpanId, SpanKind, SpanStatus } from "./types";

export const SIGNAL_KINDS = [
  "repeated_tool_call",
  "repeated_llm_call",
  "provider_error",
  "turn_limit",
  "malformed_tool_arguments",
] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];

export interface Signal {
  kind: SignalKind;
  /** The spans it is about, the one to look at first first. */
  spanIds: SpanId[];
  message: string;
}

/**
 * What the rules need of a span's payloads, small enough to read with the
 * outline.
 */
export interface SignalFacts {
  /**
   * Equal for llm and tool spans with equal recorded inputs; null for other
   * kinds, without a recorded input, or when the input was truncated
   * without a hash of the whole (two different inputs could share a
   * preview).
   */
  inputKey: string | null;
  /** Tool-call arguments that are text but not JSON. */
  malformedArguments: boolean;
  /**
   * The span's attributes say its run stopped at the turn limit: a Claude
   * Agent SDK run whose result has subtype error_max_turns (see
   * TURN_LIMIT_SUBTYPES).
   */
  turnLimitReported: boolean;
}

/** A span as the rules read it. */
export interface SignalSpan extends SignalFacts {
  spanId: SpanId;
  parentSpanId: SpanId | null;
  /** The order the span started in its trace; null when not recorded (OTLP). */
  sequence: number | null;
  name: string;
  kind: SpanKind;
  /** An LLM call's model; absent or null when not recorded. */
  model?: string | null;
  status: SpanStatus;
  startTime: string;
  endTime: string;
  error: SpanError | null;
}

const TRUNCATED_KEY = "reincarn8.truncated";
const TRUNCATED_SHA256_KEY = "sha256";

function isObject(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON with object keys sorted, so equal values have equal text, as JSONB's do. */
function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Whether `input` is a truncation marker without the hash of the whole payload. */
export function isUnhashedTruncation(input: JsonValue): boolean {
  return isObject(input) && input[TRUNCATED_KEY] !== undefined && input[TRUNCATED_SHA256_KEY] === undefined;
}

/** Text that does not parse as JSON. Blank text is no arguments, not malformed ones. */
function isMalformedJsonText(text: string): boolean {
  if (text.trim() === "") {
    return false;
  }
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

/**
 * Text arguments of the tool calls in an llm span's output, at any depth:
 * OpenAI Chat's tool_calls[].function.arguments and function_call.arguments,
 * the Responses API's function_call items, GenAI tool_call parts. Those are
 * JSON text by definition. Arguments given as objects (Anthropic's tool_use
 * input) are parsed already, and free-text tool input (Responses
 * custom_tool_call's `input`) is not under `arguments`.
 */
function argumentTexts(value: JsonValue, found: string[] = [], depth = 0): string[] {
  if (depth > 64) {
    return found;
  }
  if (Array.isArray(value)) {
    for (const item of value) argumentTexts(item, found, depth + 1);
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "arguments" && typeof item === "string") {
        found.push(item);
      } else {
        argumentTexts(item, found, depth + 1);
      }
    }
  }
  return found;
}

/**
 * Whether an llm span's output holds tool-call arguments that are not
 * JSON, or a tool span's input is text that starts like JSON but is not.
 * A plain-text tool input is not flagged: some tools take text.
 */
export function hasMalformedArguments(
  kind: SpanKind,
  toolInputText: string | null,
  llmOutput: JsonValue | undefined,
): boolean {
  if (kind === "tool" && toolInputText !== null) {
    const start = toolInputText.trimStart()[0];
    return (start === "{" || start === "[") && isMalformedJsonText(toolInputText);
  }
  if (kind === "llm" && llmOutput !== undefined && !isUnhashedTruncation(llmOutput)) {
    return argumentTexts(llmOutput).some(isMalformedJsonText);
  }
  return false;
}

/** The facts of a span whose payloads were read (payloads=true, and the in-memory repository). */
export function signalFacts(span: {
  kind: SpanKind;
  input?: JsonValue;
  output?: JsonValue;
  attributes?: { [key: string]: JsonValue };
}): SignalFacts {
  const counted = span.kind === "llm" || span.kind === "tool";
  const { input } = span;
  return {
    inputKey: counted && input !== undefined && !isUnhashedTruncation(input) ? canonicalJson(input) : null,
    malformedArguments: hasMalformedArguments(span.kind, typeof input === "string" ? input : null, span.output),
    turnLimitReported: isTurnLimitSubtype(span.attributes?.[RESULT_SUBTYPE_ATTRIBUTE]),
  };
}

/** Repeats count from this many calls: the first and two more. */
const REPEAT_THRESHOLD = 3;

/**
 * Runs of identical, successful calls under one parent, each starting
 * once the one before it in the run had ended. A failed call is left out, so a
 * retry after an error or a timeout is never a repeat; calls that overlap
 * (one prompt sampled in parallel, a fan-out) are not either.
 */
function repeatedRuns(spans: readonly SignalSpan[], key: (span: SignalSpan) => string | null): SignalSpan[][] {
  const groups = new Map<string, SignalSpan[]>();
  for (const span of spans) {
    const k = span.status === "ok" && span.inputKey !== null ? key(span) : null;
    if (k === null) continue;
    const id = `${span.parentSpanId ?? ""}\u0000${k}`;
    const group = groups.get(id);
    if (group === undefined) groups.set(id, [span]);
    else group.push(span);
  }
  const runs: SignalSpan[][] = [];
  for (const group of groups.values()) {
    const ordered = [...group].sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
    const run: SignalSpan[] = [];
    let previousEnd = Number.NEGATIVE_INFINITY;
    for (const span of ordered) {
      if (previousEnd <= Date.parse(span.startTime)) {
        run.push(span);
        previousEnd = Date.parse(span.endTime);
      }
    }
    if (run.length >= REPEAT_THRESHOLD) runs.push(run);
  }
  return runs;
}

/** The part of an error type after its last dot: OTLP's exception.type can be module-qualified. */
function typeName(error: SpanError): string {
  const type = error.type ?? "";
  return type.slice(type.lastIndexOf(".") + 1);
}

/**
 * The HTTP status in a provider SDK's error message: "Error code: 429 - {...}"
 * (openai-python, anthropic-sdk-python), "429 Rate limit reached..."
 * (openai-node), or "status 503" / "status code: 503" / "HTTP 503".
 */
function statusCode(message: string): number | null {
  const match =
    /^\s*(?:Error code:\s*)?([45]\d\d)\b/i.exec(message) ??
    /\b(?:status(?:\s*code)?|HTTP)\s*:?\s*([45]\d\d)\b/i.exec(message);
  return match?.[1] === undefined ? null : Number(match[1]);
}

export type ProviderFailure = "rate_limit" | "overloaded" | "server_error" | "timeout" | "content_filter" | "refusal";

/**
 * What a provider failure looks like. Error class names were checked in
 * openai-python (503fa93), openai-node (5daf98a), anthropic-sdk-python
 * (d95e7cf), openai-agents-python (c5b16f3) and openai-agents-js (3299bae).
 * Message patterns are a fallback, for errors recorded without the
 * provider's class.
 *
 * - rate_limit: RateLimitError; 429; "rate limit", "too many requests".
 * - overloaded: OverloadedError; 529; "overloaded".
 * - server_error: InternalServerError, ServiceUnavailableError,
 *   GatewayTimeoutError, HTTPNotImplementedError; a 5xx status;
 *   "internal server error", "service unavailable", "bad gateway".
 * - timeout: APITimeoutError, APIConnectionTimeoutError, RequestTimeoutError,
 *   ModelTimeoutError; "timed out", "request timeout".
 * - content_filter: ContentFilterFinishReasonError; "content filter",
 *   "content_filter", "content management policy" (Azure OpenAI).
 * - refusal: ModelRefusalError; "refused", "refusal".
 */
const PROVIDER_TYPES: Record<string, ProviderFailure> = {
  RateLimitError: "rate_limit",
  OverloadedError: "overloaded",
  InternalServerError: "server_error",
  ServiceUnavailableError: "server_error",
  GatewayTimeoutError: "server_error",
  HTTPNotImplementedError: "server_error",
  APITimeoutError: "timeout",
  APIConnectionTimeoutError: "timeout",
  RequestTimeoutError: "timeout",
  ModelTimeoutError: "timeout",
  ContentFilterFinishReasonError: "content_filter",
  ModelRefusalError: "refusal",
};

function providerFailure(error: SpanError): ProviderFailure | null {
  const byType = PROVIDER_TYPES[typeName(error)];
  if (byType !== undefined) return byType;
  const message = error.message;
  const status = statusCode(message);
  if (status === 429 || /\brate[ _-]?limit|\btoo many requests\b/i.test(message)) return "rate_limit";
  if (status === 529 || /\boverloaded\b/i.test(message)) return "overloaded";
  if ((status !== null && status >= 500) || /\binternal server error\b|\bservice unavailable\b|\bbad gateway\b/i.test(message)) {
    return "server_error";
  }
  if (/\btimed out\b|\brequest timeout\b/i.test(message)) return "timeout";
  if (/\bcontent[ _]filter|\bcontent management policy\b/i.test(message)) return "content_filter";
  if (/\brefus(?:al|ed)\b/i.test(message)) return "refusal";
  return null;
}

const PROVIDER_MESSAGES: Record<ProviderFailure, string> = {
  rate_limit: "the provider's rate limit (429)",
  overloaded: "an overloaded provider (529)",
  server_error: "a provider server error (5xx)",
  timeout: "a provider timeout",
  content_filter: "the provider's content filter",
  refusal: "a model refusal",
};

/**
 * A run stopped by its framework's turn or step limit, not by finishing:
 * OpenAI Agents SDK's MaxTurnsExceeded (Python) and MaxTurnsExceededError
 * (JS), "Max turns (N) exceeded"; LangGraph's GraphRecursionError (Python
 * 2d0dc8c, JS bb9e12c), "Recursion limit of N reached".
 */
const TURN_LIMIT_TYPES = new Set(["MaxTurnsExceeded", "MaxTurnsExceededError", "GraphRecursionError"]);
const TURN_LIMIT_MESSAGE = /\bmax turns \(\d+\) exceeded\b|\brecursion limit of \d+ reached\b|\bmax(?:imum)? iterations? (?:reached|exceeded)\b/i;

function isTurnLimit(error: SpanError): boolean {
  return TURN_LIMIT_TYPES.has(typeName(error)) || TURN_LIMIT_MESSAGE.test(error.message);
}

/**
 * The attribute the SDKs' Claude Agent SDK recording (claude-agent.ts,
 * claude_agent.py) sets on the agent span from the result message's
 * subtype, and the subtypes that mean the run hit its turn limit
 * (SDKResultError in sdk.d.ts of @anthropic-ai/claude-agent-sdk 0.3.356).
 * Read rather than the error's text, which the CLI words.
 */
export const RESULT_SUBTYPE_ATTRIBUTE = "claude_agent.result_subtype";
const TURN_LIMIT_SUBTYPES = new Set(["error_max_turns"]);

export function isTurnLimitSubtype(value: JsonValue | undefined): boolean {
  return typeof value === "string" && TURN_LIMIT_SUBTYPES.has(value);
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** The terminal provider failures of one kind, and the recovered attempts before them. */
export interface ProviderErrorGroup {
  failure: ProviderFailure;
  failed: SignalSpan[];
  retries: number;
}

/**
 * The LLM calls that failed on the provider and ended their caller, by
 * failure, in span order. Each counts as its retries the recovered calls
 * under the same parent that failed the same way and started no later.
 * Counted by a binary search in those calls' sorted start times, per
 * (parent, failure): filtering every span for each failed call was
 * O(failed × spans), seconds for a flat run of thousands of calls.
 */
export function providerErrorGroups(spans: readonly SignalSpan[], terminal: ReadonlySet<SpanId>): ProviderErrorGroup[] {
  const failures = new Map<SignalSpan, ProviderFailure | null>();
  for (const span of spans) {
    failures.set(span, span.kind === "llm" && span.status === "error" && span.error !== null ? providerFailure(span.error) : null);
  }
  const key = (parent: SpanId | null, failure: ProviderFailure) => `${parent === null ? "" : `p${parent}`}\u0000${failure}`;

  // The start times of the recovered attempts, per (parent, failure), sorted.
  const attempts = new Map<string, number[]>();
  for (const span of spans) {
    const failure = failures.get(span) ?? null;
    const start = Date.parse(span.startTime);
    if (failure === null || terminal.has(span.spanId) || Number.isNaN(start)) continue;
    const k = key(span.parentSpanId, failure);
    const starts = attempts.get(k);
    if (starts === undefined) attempts.set(k, [start]);
    else starts.push(start);
  }
  for (const starts of attempts.values()) starts.sort((a, b) => a - b);
  /** How many of `starts` are at or before `time`. */
  const atOrBefore = (starts: readonly number[], time: number) => {
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((starts[middle] as number) <= time) low = middle + 1;
      else high = middle;
    }
    return low;
  };

  const groups = new Map<ProviderFailure, ProviderErrorGroup>();
  for (const span of spans) {
    const failure = terminal.has(span.spanId) ? (failures.get(span) ?? null) : null;
    if (failure === null) continue;
    const start = Date.parse(span.startTime);
    const starts = attempts.get(key(span.parentSpanId, failure)) ?? [];
    const retries = Number.isNaN(start) ? 0 : atOrBefore(starts, start);
    const group = groups.get(failure);
    if (group === undefined) groups.set(failure, { failure, failed: [span], retries });
    else {
      group.failed.push(span);
      group.retries += retries;
    }
  }
  return [...groups.values()];
}

/** The signals of a trace's spans, in the order their first span started. */
export function traceSignals(spans: readonly SignalSpan[]): Signal[] {
  const signals: Array<Signal & { at: number }> = [];
  const add = (kind: SignalKind, flagged: SignalSpan[], message: string) => {
    // A loop, not Math.min(...): a spread of many thousands of spans can overflow the stack.
    let at = Number.POSITIVE_INFINITY;
    for (const span of flagged) at = Math.min(at, Date.parse(span.startTime));
    signals.push({ kind, spanIds: flagged.map((span) => span.spanId), message, at });
  };

  for (const run of repeatedRuns(spans, (span) => (span.kind === "tool" ? `${span.name}\u0000${span.inputKey}` : null))) {
    add("repeated_tool_call", run, `${run[0]?.name ?? "A tool"} was called ${run.length} times in a row with the same input: the agent may be stuck in a loop.`);
  }
  // One input sent to several models in turn (an ensemble, a judge, a
  // comparison) is not a loop: a run is one model, or calls with none recorded.
  const llmKey = (span: SignalSpan) =>
    span.kind !== "llm" || span.inputKey === null ? null : `${span.model ?? ""}\u0000${span.inputKey}`;
  for (const run of repeatedRuns(spans, llmKey)) {
    add("repeated_llm_call", run, `The model was sent the same input ${run.length} times in a row: the agent may be stuck in a loop.`);
  }

  // Only a failure the run did not recover from: a call retried, or followed
  // by more work under the same parent, is part of a normal run (see
  // failure-point.ts). Each flagged call counts the recovered attempts of the
  // same kind before it under its parent as its retries.
  for (const { failure, failed, retries } of providerErrorGroups(spans, terminalFailures(spans))) {
    const after = retries === 0 ? "" : `, after ${retries} ${plural(retries, "retry", "retries")}`;
    add(
      "provider_error",
      failed,
      `${failed.length} LLM ${plural(failed.length, "call", "calls")} failed on ${PROVIDER_MESSAGES[failure]}${after}: a provider failure, not the agent's mistake.`,
    );
  }

  // The limit's error goes up through the agent spans: the deepest one raised it.
  const limited = spans.filter(
    (span) => (span.error !== null && isTurnLimit(span.error)) || (span.status === "error" && span.turnLimitReported),
  );
  if (limited.length > 0) {
    const parents = new Map(spans.map((span) => [span.spanId, span.parentSpanId]));
    const depth = (span: SignalSpan) => {
      let level = 0;
      for (let id = span.parentSpanId; id !== null && level <= spans.length; id = parents.get(id) ?? null) level += 1;
      return level;
    };
    // Each depth once, not in every comparison.
    const depths = new Map(limited.map((span) => [span, depth(span)]));
    const ordered = [...limited].sort((a, b) => (depths.get(b) as number) - (depths.get(a) as number));
    add("turn_limit", ordered, "The run hit its framework's turn or step limit before finishing.");
  }

  const malformed = spans.filter((span) => span.malformedArguments);
  if (malformed.length > 0) {
    add(
      "malformed_tool_arguments",
      malformed,
      `${malformed.length} tool ${plural(malformed.length, "call has", "calls have")} arguments that are not valid JSON.`,
    );
  }

  return signals.sort((a, b) => a.at - b.at).map(({ at: _at, ...signal }) => signal);
}
