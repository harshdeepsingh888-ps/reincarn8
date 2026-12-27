import { STREAM_INCOMPLETE_ATTRIBUTE } from "../attributes";
import type { Mask } from "../mask";
import type { SpanReplay } from "../replay/session";
import type { CassetteSpan } from "../replay/types";
import { safeGet } from "../serialize";
import { getDefaultTracer, tracerOf, type RecordingSpan, type Tracer } from "../tracer";
import type { Reincarn8 } from "../types";
import { recordedNumber, recordedString, replayStream, servedApiPromise, type RecordedLlmCall } from "./replay";
import { servedProviderError } from "./served-errors";

export { STREAM_INCOMPLETE_ATTRIBUTE };
export const RESPONSE_ID_ATTRIBUTE = "gen_ai.response.id";
export const FINISH_REASONS_ATTRIBUTE = "gen_ai.response.finish_reasons";
/** Prompt tokens read from the provider's prompt cache: a part of the span's inputTokens. */
export const CACHE_READ_TOKENS_ATTRIBUTE = "gen_ai.usage.cache_read.input_tokens";
/** Prompt tokens written to the provider's prompt cache: a part of the span's inputTokens. */
export const CACHE_CREATION_TOKENS_ATTRIBUTE = "gen_ai.usage.cache_creation.input_tokens";
/** Anthropic: the part of the cache write kept for 5 minutes (named as Anthropic's own spans name it). */
export const CACHE_CREATION_5M_TOKENS_ATTRIBUTE = "anthropic.usage.cache_creation.ephemeral_5m_input_tokens";
/** Anthropic: the part of the cache write kept for 1 hour. */
export const CACHE_CREATION_1H_TOKENS_ATTRIBUTE = "anthropic.usage.cache_creation.ephemeral_1h_input_tokens";
/** OpenAI: the part of the cache write kept for 30 minutes (the default). */
export const OPENAI_CACHE_CREATION_30M_TOKENS_ATTRIBUTE = "openai.usage.cache_creation.ttl_30m_input_tokens";
/** OpenAI: the part of the cache write kept for 12 hours. */
export const OPENAI_CACHE_CREATION_12H_TOKENS_ATTRIBUTE = "openai.usage.cache_creation.ttl_12h_input_tokens";
/** The service tier the provider says served the call ("default", "flex", "priority", "standard", ...). */
export const SERVICE_TIER_ATTRIBUTE = "reincarn8.llm.service_tier";
/** Anthropic: the speed mode the provider says served the call ("standard" or "fast"). */
export const SPEED_ATTRIBUTE = "reincarn8.llm.speed";

/**
 * Marks a method this SDK wrapped. Symbol.for, so an ESM and a CJS copy
 * of the SDK loaded side by side still see each other's mark.
 */
const WRAPPED_MARK = Symbol.for("reincarn8.llm.wrapped");

export interface LlmWrapperOptions {
  /**
   * The Reincarn8 that records the calls. Defaults to the most recently
   * created one, looked up at call time, so wrapping before
   * createReincarn8() is fine.
   */
  reincarn8?: Reincarn8;
}

/**
 * A failure the provider reports inside a successful HTTP response (a
 * Responses API response with status "failed"), returned by an adapter so
 * the span ends with status error. Nothing is thrown to the caller.
 */
export type ReportedFailure = Error | void;

/** Collects a streamed response chunk by chunk. */
export interface StreamAccumulator {
  add(chunk: unknown): void;
  /**
   * Records what was collected (output, model, usage) on the span, which
   * then ends: `ok` is false when the stream threw.
   */
  finish(span: RecordingSpan, ok: boolean): ReportedFailure;
}

/** What differs between providers and APIs. */
export interface LlmAdapter {
  provider: string;
  recordResponse(span: RecordingSpan, response: unknown): ReportedFailure;
  createStreamAccumulator(): StreamAccumulator;
  /** In a replay: the response the client returns, rebuilt from a recorded call. */
  replayResponse(call: RecordedLlmCall, params: Record<string, unknown> | undefined): unknown;
  /**
   * In a replay: the events of a streamed response, rebuilt from a
   * recorded call. The stream accumulator reads them back to the
   * recorded output.
   */
  replayEvents(call: RecordedLlmCall, params: Record<string, unknown> | undefined): unknown[];
  /**
   * In a replay: the JSON body the API sent for a recorded call, which a
   * served withResponse() or asResponse() response holds. Default: the
   * response replayResponse rebuilds, when it adds nothing the API did not
   * send.
   */
  replayBody?(call: RecordedLlmCall, params: Record<string, unknown> | undefined): unknown;
  /**
   * The call's span name, its model and the input to record. Default:
   * "chat <model>", and the parameters without an AbortSignal.
   */
  describeCall?(
    params: Record<string, unknown>,
    mask: Mask | undefined,
  ): { name: string; model: string | undefined; input: unknown };
  /** Records on the span, as it starts, what the request says about the call. */
  onStart?(span: RecordingSpan, params: Record<string, unknown> | undefined): void;
  /** Sees every error the client throws, before the span ends with it. */
  onError?(error: unknown): void;
  /**
   * In a replay: ends the span of a call that is not made, and returns what
   * the client's method would. Default: settleFromRecording's stand-in for
   * the APIPromise that openai's and @anthropic-ai/sdk's methods return.
   */
  settle?(
    span: RecordingSpan,
    replay: SpanReplay,
    params: Record<string, unknown> | undefined,
    streamed: boolean,
  ): Promise<unknown>;
}

/** How a method answers, when its parameters do not say. */
export interface MethodOptions {
  /**
   * Whether the method streams: then it returns a promise of an async
   * generator. Default: it streams when params.stream is true, and returns
   * the client's Stream object.
   */
  streamed?: boolean;
}

type Method = (...args: unknown[]) => unknown;
type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = safeGet(record, key);
  return typeof value === "string" ? value : undefined;
}

export function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = safeGet(record, key);
  return typeof value === "number" ? value : undefined;
}

/** OpenAI cache_write_tokens_details keys, and the attributes they are recorded as. */
const OPENAI_CACHE_WRITE_SPLIT: ReadonlyArray<readonly [string, string]> = [
  ["ttl_30m_tokens", OPENAI_CACHE_CREATION_30M_TOKENS_ATTRIBUTE],
  ["ttl_12h_tokens", OPENAI_CACHE_CREATION_12H_TOKENS_ATTRIBUTE],
];

/**
 * Records an OpenAI usage's tokens (Chat Completions or Responses: `keys`
 * names its fields). The input count already includes the cached prompt
 * tokens and the tokens written to the cache (OpenAI bills each input
 * token at one rate: uncached, cached or cache write); those parts are
 * kept as attributes when the response reports them, 0 included.
 */
export function recordOpenAIUsage(
  span: RecordingSpan,
  usage: unknown,
  keys: { input: string; output: string; details: string },
): void {
  if (!isRecord(usage)) {
    return;
  }
  span.setUsage({ inputTokens: readNumber(usage, keys.input), outputTokens: readNumber(usage, keys.output) });
  const details = safeGet(usage, keys.details);
  const cached = isRecord(details) ? readNumber(details, "cached_tokens") : undefined;
  if (cached !== undefined) {
    span.setSdkAttribute(CACHE_READ_TOKENS_ATTRIBUTE, cached);
  }
  if (!isRecord(details)) {
    return;
  }
  const written = readNumber(details, "cache_write_tokens");
  if (written !== undefined) {
    span.setSdkAttribute(CACHE_CREATION_TOKENS_ATTRIBUTE, written);
  }
  const split = safeGet(details, "cache_write_tokens_details");
  if (isRecord(split)) {
    for (const [key, attribute] of OPENAI_CACHE_WRITE_SPLIT) {
      const tokens = readNumber(split, key);
      if (tokens !== undefined) {
        span.setSdkAttribute(attribute, tokens);
      }
    }
  }
}

/**
 * The prompt or input token details a served OpenAI response carries: the
 * cached and cache-write counts recorded, if any were.
 */
export function replayCachedDetails(call: RecordedLlmCall): Record<string, unknown> | undefined {
  const details: Record<string, unknown> = {};
  const cached = recordedNumber(call, CACHE_READ_TOKENS_ATTRIBUTE);
  if (cached !== undefined) {
    details.cached_tokens = cached;
  }
  const written = recordedNumber(call, CACHE_CREATION_TOKENS_ATTRIBUTE);
  if (written !== undefined) {
    details.cache_write_tokens = written;
  }
  const split: Record<string, number> = {};
  for (const [key, attribute] of OPENAI_CACHE_WRITE_SPLIT) {
    const tokens = recordedNumber(call, attribute);
    if (tokens !== undefined) {
      split[key] = tokens;
    }
  }
  if (Object.keys(split).length > 0) {
    details.cache_write_tokens_details = split;
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

/**
 * The service tier a response says served it, verbatim. "auto" is a value
 * of the request, not a tier, so it is never recorded.
 */
export function recordServiceTier(span: RecordingSpan, tier: string | undefined): void {
  if (tier !== undefined && tier !== "auto") {
    span.setSdkAttribute(SERVICE_TIER_ATTRIBUTE, tier);
  }
}

/** The service_tier field of a served OpenAI response: the recorded tier, or no field. */
export function replayServiceTier(call: RecordedLlmCall): { service_tier?: string } {
  const tier = recordedString(call, SERVICE_TIER_ATTRIBUTE);
  return tier === undefined ? {} : { service_tier: tier };
}

export function resolveTracer(options: LlmWrapperOptions | undefined): Tracer | undefined {
  const reincarn8 = options?.reincarn8;
  // tracerOf() of something that is not a Reincarn8 is undefined: untraced.
  return reincarn8 === undefined ? getDefaultTracer() : tracerOf(reincarn8);
}

/**
 * The request parameters as the span's input: the first argument, minus
 * values that are not request data (an AbortSignal). The second argument
 * holds transport options (headers, timeouts) and is never recorded.
 */
function requestInput(params: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const key of Object.keys(params)) {
    const value = safeGet(params, key);
    if (typeof AbortSignal !== "undefined" && value instanceof AbortSignal) {
      continue;
    }
    input[key] = value;
  }
  return input;
}

/**
 * Wraps the iterator of a streamed response: chunks pass through as they
 * are, and the span ends when the stream finishes, fails, or is abandoned
 * (return() is called, as `break` in a for await loop does).
 */
function instrumentIterator(
  iterator: AsyncIterator<unknown>,
  accumulator: StreamAccumulator,
  span: RecordingSpan,
  tracer: Tracer,
  onError: (error: unknown) => void = () => {},
): Required<AsyncIterator<unknown>> & AsyncIterable<unknown> {
  let finished = false;
  const finish = (outcome: Outcome, incomplete: boolean) => {
    if (finished) {
      return;
    }
    finished = true;
    let failure: ReportedFailure = undefined;
    try {
      failure = accumulator.finish(span, outcome.ok);
      if (incomplete) {
        span.setSdkAttribute(STREAM_INCOMPLETE_ATTRIBUTE, true);
      }
    } catch (error) {
      tracer.report("internal", "Could not read a streamed LLM response", error);
    }
    span.end(endOutcome(outcome, failure));
  };

  return {
    async next(...args: [] | [unknown]) {
      try {
        const result = await iterator.next(...args);
        if (result.done === true) {
          finish({ ok: true, value: undefined }, false);
        } else {
          try {
            accumulator.add(result.value);
          } catch (error) {
            tracer.report("internal", "Could not read a streamed LLM chunk", error);
          }
        }
        return result;
      } catch (error) {
        onError(error);
        finish({ ok: false, error }, false);
        throw error;
      }
    },
    async return(value?: unknown) {
      finish({ ok: true, value: undefined }, true);
      return typeof iterator.return === "function"
        ? iterator.return(value)
        : { done: true as const, value };
    },
    async throw(error?: unknown) {
      finish({ ok: false, error }, false);
      if (typeof iterator.throw === "function") {
        return iterator.throw(error);
      }
      throw error;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

/** The outcome to end a span with: an error thrown, else a reported failure, else ok. */
function endOutcome(outcome: Outcome, failure: ReportedFailure): Outcome {
  if (!outcome.ok) {
    return outcome;
  }
  return failure instanceof Error ? { ok: false, error: failure } : { ok: true, value: undefined };
}

function isAsyncIterator(value: unknown): value is AsyncIterator<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof safeGet(value, "next") === "function"
  );
}

/**
 * Replaces the function `stream[key]` on the instance itself with one that
 * instruments the first iterator it returns. Later iterators pass through
 * untouched, so each chunk reaches the accumulator exactly once. False if
 * the property cannot be replaced.
 */
function replaceIteratorSource(
  stream: object,
  key: PropertyKey,
  source: (...args: unknown[]) => unknown,
  descriptor: PropertyDescriptor,
  instrument: (iterator: AsyncIterator<unknown>) => AsyncIterator<unknown>,
): boolean {
  if (descriptor.writable !== true && descriptor.configurable !== true) {
    return false;
  }
  Object.defineProperty(stream, key, {
    ...descriptor,
    value: function (this: unknown, ...args: unknown[]): unknown {
      const iterator = Reflect.apply(source, this, args);
      return isAsyncIterator(iterator) ? instrument(iterator) : iterator;
    },
  });
  return true;
}

/**
 * Makes reading `stream` feed the span, without replacing the stream: the
 * caller still gets the provider's own Stream object, with its instanceof
 * checks, .controller and other methods unchanged. False if the stream
 * cannot be instrumented.
 *
 * There are two ways in, and the first one read feeds the span:
 * - `iterator`, an own function property of OpenAI's and Anthropic's Stream
 *   that their Symbol.asyncIterator, toReadableStream() and tee() read, some
 *   versions of tee() directly;
 * - Symbol.asyncIterator. OpenAI's chat streams have one of their own, which
 *   from openai 7.80.0 reads the response without calling `iterator`.
 *
 * When one calls the other, only one of them is instrumented, so each chunk is
 * recorded once.
 */
function instrumentStream(
  stream: object,
  accumulator: StreamAccumulator,
  span: RecordingSpan,
  tracer: Tracer,
): boolean {
  let instrumented = false;
  const instrument = (iterator: AsyncIterator<unknown>): AsyncIterator<unknown> => {
    if (instrumented) {
      return iterator;
    }
    instrumented = true;
    return instrumentIterator(iterator, accumulator, span, tracer);
  };

  const own = Object.getOwnPropertyDescriptor(stream, "iterator");
  const source =
    own !== undefined &&
    typeof own.value === "function" &&
    replaceIteratorSource(stream, "iterator", own.value, own, instrument);
  const iterable = replaceAsyncIterator(stream, instrument);
  return source || iterable;
}

/** replaceIteratorSource for what `for await` reads: `stream[Symbol.asyncIterator]`. */
function replaceAsyncIterator(
  stream: object,
  instrument: (iterator: AsyncIterator<unknown>) => AsyncIterator<unknown>,
): boolean {
  const original = safeGet(stream, Symbol.asyncIterator);
  if (typeof original !== "function") {
    return false;
  }
  return replaceIteratorSource(
    stream,
    Symbol.asyncIterator,
    original as (...args: unknown[]) => unknown,
    { configurable: true, writable: true, enumerable: false },
    instrument,
  );
}

/** `iterator`, with each of its methods run in the span's context. */
function iteratorInContext(iterator: AsyncIterator<unknown>, span: RecordingSpan, tracer: Tracer): AsyncIterator<unknown> {
  const { next, return: finish, throw: fail } = iterator;
  const run = (method: typeof next | NonNullable<typeof finish>, args: unknown[]) =>
    tracer.storage.run(
      span.context,
      () => Reflect.apply(method, iterator, args) as Promise<IteratorResult<unknown>>,
    );
  return {
    next: (...args) => run(next, args),
    ...(typeof finish === "function" ? { return: (value) => run(finish, [value]) } : {}),
    ...(typeof fail === "function" ? { throw: (error) => run(fail, [error]) } : {}),
  };
}

/**
 * Makes reading an async generator feed the span. A generator is its own
 * iterator and callers may call next() on it directly, so its methods are
 * replaced on the object itself, which the caller still gets. The generator
 * runs in the span's context, as the call did: what it does between two
 * chunks, such as running a tool, belongs to the call and not to whoever
 * reads it. False if it is not one, or cannot be changed.
 */
function instrumentGenerator(
  generator: object,
  accumulator: StreamAccumulator,
  span: RecordingSpan,
  tracer: Tracer,
  onError: (error: unknown) => void,
): boolean {
  if (!isAsyncIterator(generator) || !Object.isExtensible(generator)) {
    return false;
  }
  const traced = instrumentIterator(iteratorInContext(generator, span, tracer), accumulator, span, tracer, onError);
  for (const key of ["next", "return", "throw"] as const) {
    Object.defineProperty(generator, key, { configurable: true, writable: true, enumerable: false, value: traced[key] });
  }
  return true;
}

export function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return isObjectLike(value) && typeof safeGet(value, Symbol.asyncIterator) === "function";
}

/**
 * Makes reading an async iterable a call returned feed the call's span: the
 * span ends when the iteration does, and what the iterable does between two
 * values runs in the span's context. The caller keeps the object it got:
 * an async generator, read by `for await` or by calling next() on it, or
 * any other object `for await` reads (its first iterator feeds the span).
 * False if `value` cannot be changed (a frozen one): the span is then still
 * the caller's to end.
 */
export function instrumentAsyncIterable(
  value: object,
  accumulator: StreamAccumulator,
  span: RecordingSpan,
  tracer: Tracer,
): boolean {
  if (!Object.isExtensible(value)) {
    return false;
  }
  const generator = instrumentGenerator(value, accumulator, span, tracer, () => {});
  let instrumented = false;
  const iterable = replaceAsyncIterator(value, (iterator) => {
    if (instrumented || (generator && iterator === value)) {
      return iterator;
    }
    instrumented = true;
    return instrumentIterator(iteratorInContext(iterator, span, tracer), accumulator, span, tracer);
  });
  return generator || iterable;
}

/** Records a settled response; a stream's span stays open until it is consumed. */
function onResponse(
  adapter: LlmAdapter,
  tracer: Tracer,
  span: RecordingSpan,
  streamed: boolean,
  value: unknown,
  method: MethodOptions,
): void {
  let failure: ReportedFailure = undefined;
  try {
    if (streamed && typeof value === "object" && value !== null) {
      if (
        method.streamed === true &&
        instrumentGenerator(value, adapter.createStreamAccumulator(), span, tracer, (error) => seeError(adapter, error))
      ) {
        return;
      }
      if (instrumentStream(value, adapter.createStreamAccumulator(), span, tracer)) {
        return;
      }
    }
    failure = adapter.recordResponse(span, value);
  } catch (error) {
    tracer.report("internal", "Could not read an LLM response", error);
  }
  span.end(endOutcome({ ok: true, value: undefined }, failure));
}

/** Shows a client's error to the adapter; recording must not replace the error. */
function seeError(adapter: LlmAdapter, error: unknown): void {
  try {
    adapter.onError?.(error);
  } catch {
    // The caller gets the client's error either way.
  }
}

/** The default describeCall: see LlmAdapter. */
function describeChat(params: Record<string, unknown>): { name: string; model: string | undefined; input: unknown } {
  const model = readString(params, "model");
  return { name: model === undefined || model === "" ? "chat" : `chat ${model}`, model, input: requestInput(params) };
}

/**
 * One LLM call as an "llm" span. Returns exactly what the original method
 * returns: the provider's own promise object (an APIPromise keeps
 * .withResponse() and its other methods), observed through then(), never
 * replaced. Together with Tracer.run, the one place that invokes LLM calls.
 */
export function traceLlmCall(
  adapter: LlmAdapter,
  original: Method,
  thisArg: unknown,
  args: unknown[],
  options: LlmWrapperOptions | undefined,
  method: MethodOptions = {},
): unknown {
  const tracer = resolveTracer(options);
  if (tracer === undefined || !tracer.active) {
    return Reflect.apply(original, thisArg, args);
  }

  const params = isRecord(args[0]) ? args[0] : undefined;
  const streamed = method.streamed ?? (params !== undefined && safeGet(params, "stream") === true);

  let span: RecordingSpan | undefined;
  try {
    const described =
      adapter.describeCall === undefined ? describeChat(params ?? {}) : adapter.describeCall(params ?? {}, tracer.config.mask);
    span = tracer.startSpan({
      name: described.name,
      kind: "llm",
      ...(params === undefined ? {} : { input: { value: described.input } }),
      newTrace: false,
      canServe: true,
    });
    span?.setModel(described.model, adapter.provider);
  } catch (error) {
    tracer.report("internal", "Could not start an LLM span; the call runs untraced", error);
    span = undefined;
  }
  if (span === undefined) {
    return Reflect.apply(original, thisArg, args);
  }
  try {
    adapter.onStart?.(span, params);
  } catch (error) {
    tracer.report("internal", "Could not read an LLM request", error);
  }
  const replay = span.replay;
  if (replay !== undefined && replay.action !== "run") {
    if (adapter.settle !== undefined) {
      return adapter.settle(span, replay, params, streamed);
    }
    return settleFromRecording(adapter, span, replay, params, streamed, args[1], thisArg);
  }

  const active = span;
  const fail = (error: unknown) => {
    seeError(adapter, error);
    active.end({ ok: false, error });
  };
  let result: unknown;
  try {
    result = tracer.storage.run(active.context, () => Reflect.apply(original, thisArg, args));
  } catch (error) {
    fail(error);
    throw error;
  }

  const then = isObjectLike(result) ? safeGet(result, "then") : undefined;
  if (typeof then !== "function") {
    onResponse(adapter, tracer, active, streamed, result, method);
    return result;
  }
  const onValue = (value: unknown) => onResponse(adapter, tracer, active, streamed, value, method);
  try {
    if (!observeApiPromise(result as object, active, onValue)) {
      // A plain promise: observing it reads nothing the caller would not.
      // Registered before the caller can await, so a stream is instrumented
      // before the caller first iterates it.
      whenSettled(result, onValue, fail);
    }
  } catch (error) {
    tracer.report("internal", "Could not observe an LLM call's promise", error);
    active.end({ ok: true, value: undefined });
  }
  return result;
}

/**
 * An LLM call a replay does not make: the recorded call it is served
 * from, or the recorded or replay error. Ends the span (with the recorded
 * model and output, and no usage: nothing was spent). Shared by every LLM
 * integration, so they all serve and refuse calls alike.
 */
export function serveLlmCall(
  span: RecordingSpan,
  replay: SpanReplay,
  provider: string,
  servedError?: (error: unknown, recorded: CassetteSpan["error"]) => unknown,
): { ok: true; call: RecordedLlmCall } | { ok: false; error: unknown } {
  const source = replay.source;
  if (replay.action === "serve" && source !== undefined) {
    const outcome = replay.session.servedOutcome(source);
    if (!outcome.ok) {
      const error = servedError === undefined ? outcome.error : servedError(outcome.error, source.span.error);
      span.end({ ok: false, error });
      return { ok: false, error };
    }
    const recorded = source.span;
    span.setModel(recorded.model ?? undefined, recorded.provider ?? provider);
    span.setOutput(outcome.value);
    span.end({ ok: true, value: undefined });
    return {
      ok: true,
      call: {
        spanId: recorded.spanId,
        output: outcome.value,
        model: recorded.model,
        startTime: recorded.startTime,
        attributes: recorded.attributes,
        usage: { inputTokens: recorded.usage.inputTokens, outputTokens: recorded.usage.outputTokens },
      },
    };
  }
  const error = replay.error ?? new Error("reincarn8: replay refused this call");
  span.end({ ok: false, error });
  return { ok: false, error };
}

/**
 * A replayed call that is not made: the client's response rebuilt from
 * the recording (a stream of rebuilt events when the call streams), or the
 * recorded or replay error, as a rejected promise. The span ends at once.
 */
function settleFromRecording(
  adapter: LlmAdapter,
  span: RecordingSpan,
  replay: SpanReplay,
  params: Record<string, unknown> | undefined,
  streamed: boolean,
  transport: unknown,
  resource: unknown,
): Promise<unknown> {
  const served = serveLlmCall(span, replay, adapter.provider, (error, recorded) =>
    // An openai or anthropic call that failed rejects with the SDK's own
    // error class, built from the wrapped client's (resource._client).
    servedProviderError(isObjectLike(resource) ? safeGet(resource, "_client") : undefined, error, recorded),
  );
  const request = { params, options: transport };
  if (!served.ok) {
    return servedApiPromise(Promise.reject(served.error), request);
  }
  if (streamed) {
    return servedApiPromise(Promise.resolve(replayStream(adapter.replayEvents(served.call, params), transport)), request, {
      kind: "stream",
    });
  }
  const value = adapter.replayResponse(served.call, params);
  const body = adapter.replayBody === undefined ? value : adapter.replayBody(served.call, params);
  return servedApiPromise(Promise.resolve(value), request, { kind: "json", body });
}

function isObjectLike(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * Calls `onFulfilled` or `onRejected` once `value` settles, at once if it
 * is not a thenable. Never throws, and leaves no unhandled rejection: it
 * runs inside the client's own calls, and recording must not fail them.
 */
function whenSettled(
  value: unknown,
  onFulfilled: (value: unknown) => void,
  onRejected: (error: unknown) => void,
): void {
  const safely = (record: (arg: unknown) => void) => (arg: unknown) => {
    try {
      record(arg);
    } catch {
      // Recording failed; the call's result is unaffected.
    }
  };
  try {
    const then = isObjectLike(value) ? safeGet(value, "then") : undefined;
    if (typeof then === "function") {
      Reflect.apply(then, value, [safely(onFulfilled), safely(onRejected)]);
    } else {
      safely(onFulfilled)(value);
    }
  } catch {
    // An odd thenable: the call goes on unobserved.
  }
}

/** What the span of one APIPromise and the promises derived from it share. */
interface ApiPromiseObservation {
  span: RecordingSpan;
  onValue: (value: unknown) => void;
  /** The span has its outcome: the first parse, an error, or a raw response. */
  settled: boolean;
  /** Some promise of this request has begun to parse the response. */
  parseBegun: boolean;
}

function settleObservation(observation: ApiPromiseObservation, record: () => void): void {
  if (!observation.settled) {
    observation.settled = true;
    record();
  }
}

/**
 * Replaces the function `promise[key]` with `replacement(original)`, as an
 * own property. False if it is missing or cannot be replaced.
 */
function hookFunction(
  promise: object,
  key: string,
  replacement: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
): boolean {
  const original = safeGet(promise, key);
  if (typeof original !== "function") {
    return false;
  }
  const own = Object.getOwnPropertyDescriptor(promise, key);
  if (own !== undefined && own.writable !== true && own.configurable !== true) {
    return false;
  }
  try {
    Object.defineProperty(promise, key, {
      ...(own ?? { enumerable: false }),
      configurable: own?.configurable ?? true,
      writable: own?.writable ?? true,
      value: replacement(original as (...args: unknown[]) => unknown),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Observes an APIPromise, the promise openai's and @anthropic-ai/sdk's
 * methods return, through the client's own parse, without parsing it.
 *
 * An APIPromise reads the response body when it is parsed: when the caller
 * awaits it or calls withResponse(). Calling its then() here would read the
 * body before the caller does, and break what reads it again:
 * asResponse() hands the caller the body unread, and the parse() helpers
 * (chat.completions.parse(), responses.parse()) derive a second promise
 * with _thenUnwrap() that parses the same response again. So instead:
 *
 * - `parseResponse`, an own property each parse calls, is wrapped to
 *   record the first parse, whoever starts it;
 * - _thenUnwrap() is wrapped so that a derived promise is observed the
 *   same way, for the same span: whichever parses first is recorded;
 * - HTTP and network errors are seen on `responsePromise`, which holds no
 *   body;
 * - a response taken with asResponse() before any parse has begun may
 *   never be parsed, so the span ends then, without output.
 *
 * False if `promise` is not an APIPromise; nothing is changed then.
 */
function observeApiPromise(
  promise: object,
  span: RecordingSpan,
  onValue: (value: unknown) => void,
): boolean {
  return hookApiPromise(promise, { span, onValue, settled: false, parseBegun: false });
}

function hookApiPromise(promise: object, observation: ApiPromiseObservation): boolean {
  const responsePromise = safeGet(promise, "responsePromise");
  const responseThen = isObjectLike(responsePromise) ? safeGet(responsePromise, "then") : undefined;
  const parse = Object.getOwnPropertyDescriptor(promise, "parseResponse");
  if (typeof responseThen !== "function" || typeof parse?.value !== "function") {
    return false;
  }
  const fail = (error: unknown) =>
    settleObservation(observation, () => observation.span.end({ ok: false, error }));

  const hooked = hookFunction(promise, "parseResponse", (original) =>
    function (this: unknown, ...args: unknown[]): unknown {
      observation.parseBegun = true;
      const parsed = Reflect.apply(original, this, args);
      if (!observation.settled) {
        whenSettled(parsed, (value) => settleObservation(observation, () => observation.onValue(value)), fail);
      }
      return parsed;
    },
  );
  if (!hooked) {
    return false;
  }
  whenSettled(responsePromise, () => {}, fail);

  hookFunction(promise, "_thenUnwrap", (original) =>
    function (this: unknown, ...args: unknown[]): unknown {
      const derived = Reflect.apply(original, this, args);
      if (isObjectLike(derived)) {
        try {
          hookApiPromise(derived, observation);
        } catch {
          // The derived promise works as it is; only its parse goes unseen.
        }
      }
      return derived;
    },
  );

  hookFunction(promise, "asResponse", (original) =>
    function (this: unknown, ...args: unknown[]): unknown {
      const response = Reflect.apply(original, this, args);
      whenSettled(
        response,
        () => {
          if (!observation.parseBegun) {
            settleObservation(observation, () => observation.span.end({ ok: true, value: undefined }));
          }
        },
        () => {},
      );
      return response;
    },
  );
  return true;
}

/** The object at `path` under `root` (client.chat.completions), if there is one. */
export function resourceAt(root: unknown, path: readonly string[]): object | undefined {
  let current: unknown = root;
  for (const key of path) {
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    current = safeGet(current, key);
  }
  return typeof current === "object" && current !== null ? current : undefined;
}

/**
 * Makes client.withOptions() return a wrapped copy too, by `wrap`: a copy
 * builds its resources afresh, without this instance's traced methods, so a
 * caller that sends a request through one would otherwise go unrecorded.
 * Idempotent.
 */
export function patchCopies(client: object, wrap: (copy: object) => unknown): void {
  patchReturn(client, "withOptions", (copy) => {
    if (copy !== null && typeof copy === "object") {
      wrap(copy);
    }
  });
}

/**
 * Has `then` see what `target[method]` returns before its caller does. The
 * caller gets that same value, whatever `then` does. Patching twice does
 * nothing, and an unexpected shape is left alone. Never throws.
 */
export function patchReturn(target: object, method: string, then: (returned: unknown) => void): void {
  const original = safeGet(target, method);
  if (typeof original !== "function" || safeGet(original, WRAPPED_MARK) === true) {
    return;
  }
  const patched = function (this: unknown, ...args: unknown[]): unknown {
    const returned = (original as Method).apply(this, args);
    try {
      then(returned);
    } catch {
      // Leave it untraced rather than break it.
    }
    return returned;
  };
  try {
    Object.defineProperty(patched, WRAPPED_MARK, { value: true });
    Object.defineProperty(patched, "name", { value: original.name, configurable: true });
    Object.defineProperty(target, method, { configurable: true, writable: true, enumerable: false, value: patched });
  } catch {
    // An unexpected shape: leave it untraced rather than break it.
  }
}

/**
 * Replaces `resource[method]` on the instance with a traced version.
 * Wrapping twice does nothing; a missing method is left alone, and so is
 * one that cannot be replaced (a frozen resource). Never throws.
 */
export function patchMethod(
  resource: object | undefined,
  method: string,
  adapter: LlmAdapter,
  options: LlmWrapperOptions | undefined,
  methodOptions?: MethodOptions,
): void {
  if (resource === undefined) {
    return;
  }
  const original = safeGet(resource, method);
  if (typeof original !== "function" || safeGet(original, WRAPPED_MARK) === true) {
    return;
  }

  const traced = function (this: unknown, ...args: unknown[]): unknown {
    return traceLlmCall(adapter, original as Method, this, args, options, methodOptions);
  };
  try {
    Object.defineProperty(traced, WRAPPED_MARK, { value: true });
    Object.defineProperty(traced, "name", { value: original.name, configurable: true });
    Object.defineProperty(resource, method, {
      configurable: true,
      writable: true,
      enumerable: false,
      value: traced,
    });
  } catch {
    // An unexpected client shape: leave it untraced rather than break it.
  }
}
