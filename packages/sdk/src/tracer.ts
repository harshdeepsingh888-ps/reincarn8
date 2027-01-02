import { AsyncLocalStorage } from "node:async_hooks";

import {
  DROPPED_ATTRIBUTES_ATTRIBUTE,
  MAX_SPAN_ATTRIBUTES,
  OUTPUT_SOURCE_ATTRIBUTE,
  TRUNCATED_FIELDS_ATTRIBUTE,
} from "./attributes";
import { createExporter, type Exporter } from "./exporter";
import { INVALID_SPAN_ID, INVALID_TRACE_ID, newSpanId, newTraceId, type RandomBytes } from "./ids";
import type { Mask } from "./mask";
import { MIN_PAYLOAD_BYTES, resolveConfig, type Environment, type ResolvedConfig } from "./options";
import { fetchCassette, isTraceId, validateCassette, type CassetteFetch } from "./replay/cassette";
import { ReplaySetupError } from "./replay/errors";
import { TraceRecorder } from "./record";
import { findBreak, type FindBreakOptions, type FindBreakResult } from "./replay/find-break";
import { readReplayOptions } from "./replay/options";
import { nothingRecordedMessage } from "./replay/messages";
import { ReplaySession, type SpanReplay } from "./replay/session";
import type { Cassette, RecordResult, ReplayOptions, ReplayResult } from "./replay/types";
import { createReport, type Report } from "./report";
import { sendScore } from "./score";
import { sharedState } from "./shared-state";
import {
  clampCostUsd,
  clampLabel,
  clampText,
  clampTokenCount,
  describeError,
  isBlank,
  iterableKind,
  MAX_INT4,
  MAX_LABEL_LENGTH,
  MAX_NAME_LENGTH,
  safeGet,
  safeString,
  serializePayload,
  toJsonValue,
  type Payload,
  type UnrecordedIterable,
} from "./serialize";
import type {
  Reincarn8,
  Reincarn8Options,
  Reincarn8Stats,
  ExportedSpan,
  JsonObject,
  JsonValue,
  Score,
  SpanHandle,
  SpanKind,
  SpanOptions,
  Usage,
  WrapOptions,
} from "./types";

const SPAN_KINDS: readonly SpanKind[] = ["agent", "llm", "tool", "retrieval", "function"];
const DEFAULT_SPAN_NAME = "unnamed";

export { TRUNCATED_FIELDS_ATTRIBUTE };

interface TraceState {
  readonly traceId: string;
  /** Sequence of the next span to start in this trace. */
  nextSequence: number;
  /**
   * The wall clock and the monotonic clock read once, when the trace
   * started. Every time in the trace is the anchor plus monotonic time
   * since, so children start and end within their parents even when the
   * two clocks disagree (Date.now() ticks in whole, sometimes coarse,
   * milliseconds, and the wall clock can be stepped).
   */
  readonly wallAnchorMs: number;
  readonly monotonicAnchorMs: number;
  /** Set on the trace an r8.replay runs as: every span in it is matched to the recording. */
  readonly replay?: ReplaySession;
  /** Set on the trace an r8.record runs as: its spans are collected into a cassette. */
  readonly recorder?: TraceRecorder;
}

export interface SpanContext {
  readonly trace: TraceState;
  readonly span: RecordingSpan;
}

/**
 * How a call ended. `unread`: its caller got the value to iterate, so unless
 * the value's JSON holds something (isBlank), what the caller read was not
 * recorded, and the span says so instead of giving a blank output.
 */
type Outcome =
  | { ok: true; value: unknown; unread?: UnrecordedIterable | undefined }
  | { ok: false; error: unknown };

export interface StartSpanRequest {
  name: unknown;
  kind: SpanKind;
  /** Wrapped so that an input of `undefined` can still be told from none. */
  input?: { value: unknown };
  attributes?: unknown;
  /** trace() always starts a new trace; span() only without an active span. */
  newTrace: boolean;
  /** SpanOptions.replay / WrapOptions.replay. */
  replay?: "cache" | "rerun";
  /**
   * In a replay, a served or refused call returns a promise rather than a
   * value: set by wrap() for an async function. trace() and span() always
   * return a promise anyway.
   */
  returnsPromise?: boolean;
  /** Whether the caller can serve a recorded result in a replay (run() and the LLM wrappers can). */
  canServe?: boolean;
  /**
   * For run(): ends the span with what the function returned, now or once
   * the caller has read it. For a caller known to read it in its own way, as
   * the AI SDK does. Default: endWhenSettled.
   */
  endSpan?: (span: RecordingSpan, result: unknown) => void;
  /**
   * When the span started, on config.monotonicNow()'s clock; default now.
   * For spans built after the fact from a message stream (claude-agent.ts).
   */
  startMonotonicMs?: number;
}

/** Handed to user code when nothing is recorded. */
export const NOOP_SPAN_HANDLE: SpanHandle = Object.freeze({
  traceId: INVALID_TRACE_ID,
  spanId: INVALID_SPAN_ID,
  setAttributes() {},
  setModel() {},
  setUsage() {},
  setOutput() {},
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** Own enumerable entries, each read through safeGet. */
function copyEntries(source: unknown, target: Record<string, unknown>): void {
  if (!isRecord(source)) {
    return;
  }
  for (const key of Object.keys(source)) {
    target[key] = safeGet(source, key);
  }
}

function toIsoString(epochMs: number): string {
  return new Date(Math.floor(epochMs)).toISOString();
}

/** A span's name as it is exported: text, cut to the limit, never empty. */
function spanNameText(name: unknown): string {
  const text = typeof name === "string" ? name : safeString(name);
  return text.length > 0 ? clampText(text, MAX_NAME_LENGTH) : DEFAULT_SPAN_NAME;
}

/** An `async function`: wrap() serves such a function's recording as a promise. */
function isAsyncFunction(fn: unknown): boolean {
  return Object.prototype.toString.call(fn) === "[object AsyncFunction]";
}

/**
 * One span between start and end. Everything the user hands over is kept
 * as is and serialized once, at the end.
 */
export class RecordingSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly handle: SpanHandle;
  readonly context: SpanContext;
  /** This span's part in a replay; undefined outside one. */
  replay: SpanReplay | undefined;

  private readonly parentSpanId: string | undefined;
  private readonly name: unknown;
  private readonly kind: SpanKind;
  private readonly sequence: number;
  private readonly startWallMs: number;
  private readonly startMonotonicMs: number;
  /**
   * The input, serialized when the call started: a function that mutates
   * its arguments must not record their later state, which the replay
   * (comparing the call-time input) would see as another input. Undefined
   * when not captured, or when the span is never exported or replayed.
   */
  readonly inputPayload: Payload | undefined;
  /** The setOutput value, serialized when it was set (undefined payload: none recorded). */
  private output: { payload: Payload | undefined } | undefined;
  private readonly attributes: Record<string, unknown> = {};
  private readonly sdkAttributes: JsonObject = {};
  /** Attributes that hold content, serialized when they were set. */
  private readonly contentAttributes = new Map<string, Payload>();
  private model: unknown;
  private provider: unknown;
  private readonly usage: Record<keyof Usage, unknown> = {
    inputTokens: undefined,
    outputTokens: undefined,
    costUsd: undefined,
  };
  private ended = false;
  /** Whether user code called the handle's setOutput (adapters call setOutput directly). */
  private outputSetByUser = false;
  /** Spans of a replay without a server are matched but not sent. */
  private readonly exported: boolean;
  private readonly recorder: TraceRecorder | undefined;

  constructor(
    private readonly tracer: Tracer,
    request: StartSpanRequest,
    trace: TraceState,
    parent: RecordingSpan | undefined,
  ) {
    this.traceId = trace.traceId;
    this.spanId = newSpanId(tracer.random);
    this.parentSpanId = parent?.spanId;
    this.exported = tracer.recording;
    this.recorder = trace.recorder;
    this.recorder?.started();
    this.replay = undefined;
    this.name = request.name;
    this.kind = request.kind;
    this.sequence = Math.min(trace.nextSequence, MAX_INT4);
    trace.nextSequence += 1;
    this.startMonotonicMs = request.startMonotonicMs ?? tracer.config.monotonicNow();
    this.startWallMs = trace.wallAnchorMs + (this.startMonotonicMs - trace.monotonicAnchorMs);
    this.inputPayload =
      request.input !== undefined && tracer.captureContent && (this.exported || trace.recorder !== undefined || trace.replay !== undefined)
        ? snapshotPayload(tracer, request.input.value, "input")
        : undefined;
    copyEntries(request.attributes, this.attributes);
    this.context = { trace, span: this };

    const guard = (method: string, action: () => void) => {
      if (this.ended) {
        tracer.report(
          "span_already_ended",
          `span.${method}() was called after the span ended; the call was ignored`,
        );
        return;
      }
      try {
        action();
      } catch (error) {
        tracer.report("internal", `span.${method}() failed`, error);
      }
    };

    this.handle = Object.freeze({
      traceId: this.traceId,
      spanId: this.spanId,
      setAttributes: (attributes: Record<string, unknown>) =>
        guard("setAttributes", () => copyEntries(attributes, this.attributes)),
      setModel: (model: string, provider?: string) =>
        guard("setModel", () => this.setModel(model, provider)),
      setUsage: (usage: Usage) => guard("setUsage", () => this.setUsage(usage)),
      setOutput: (output: unknown) =>
        guard("setOutput", () => {
          this.setOutput(output);
          this.outputSetByUser = true;
        }),
    });
  }

  get isEnded(): boolean {
    return this.ended;
  }

  setModel(model: unknown, provider?: unknown): void {
    if (typeof model === "string") {
      this.model = model;
    }
    if (typeof provider === "string") {
      this.provider = provider;
    }
  }

  setUsage(usage: unknown): void {
    if (!isRecord(usage)) {
      return;
    }
    for (const key of ["inputTokens", "outputTokens", "costUsd"] as const) {
      if (hasOwn(usage, key)) {
        const value = safeGet(usage, key);
        if (value !== undefined) {
          this.usage[key] = value;
        }
      }
    }
  }

  setOutput(output: unknown): void {
    // Serialized now, as the input is at the start: a value the caller
    // mutates after setting it records its set-time state.
    const { captureContent } = this.tracer.config;
    this.output = {
      payload: captureContent && (this.exported || this.recorder !== undefined) ? snapshotPayload(this.tracer, output, "output") : undefined,
    };
  }

  /**
   * For attributes the SDK records itself (reincarn8.*, gen_ai.*). Their
   * values can still come from a provider's response, so they are cleaned
   * like labels.
   */
  setSdkAttribute(key: string, value: JsonValue): void {
    this.sdkAttributes[key] = cleanSdkValue(value);
  }

  /** What the client's mask leaves of `value`, for an SDK attribute that can quote content. */
  masked(value: unknown): JsonValue | undefined {
    return toJsonValue(value, undefined, this.tracer.config.mask);
  }

  /** The client's mask, for content whose texts belong together. */
  get mask(): Mask | undefined {
    return this.tracer.config.mask;
  }

  /**
   * For an SDK attribute that holds content (what a prompt or a reply says,
   * or quotes): recorded as given, its strings not cut, and only with
   * captureContent. The span's content attributes share one maxPayloadBytes;
   * one over what is left becomes a truncation marker, and is listed in
   * reincarn8.truncated_fields by its key. Without captureContent,
   * `metadata` is recorded in its place, if given.
   */
  setContentAttribute(key: string, value: unknown, metadata?: JsonValue): void {
    const { captureContent, maxPayloadBytes } = this.tracer.config;
    if (!captureContent) {
      if (metadata !== undefined) {
        this.setSdkAttribute(key, metadata);
      }
      return;
    }
    if (!this.exported && this.recorder === undefined) {
      return;
    }
    this.contentAttributes.delete(key);
    let used = 0;
    for (const { value: other } of this.contentAttributes.values()) {
      used += Buffer.byteLength(JSON.stringify(other), "utf8");
    }
    const payload = snapshotPayload(this.tracer, value, key, Math.max(MIN_PAYLOAD_BYTES, maxPayloadBytes - used));
    if (payload !== undefined) {
      this.contentAttributes.set(key, payload);
    }
  }

  /**
   * Ends the span once; later calls do nothing. Never throws. endMonotonicMs:
   * when it ended, on config.monotonicNow()'s clock (default now).
   */
  end(outcome: Outcome, endMonotonicMs?: number): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    let exported: ExportedSpan | undefined;
    try {
      const endMs = endMonotonicMs ?? this.tracer.config.monotonicNow();
      const durationMs = Math.max(0, endMs - this.startMonotonicMs);
      this.replay?.session.onSpanEnd(this.replay, outcome.ok ? "ok" : "error", durationMs);
      if (this.exported || this.recorder !== undefined) {
        exported = this.toExportedSpan(outcome, this.startWallMs + durationMs);
      }
      if (this.exported && exported !== undefined) {
        this.tracer.exporter?.enqueue(exported);
      }
    } catch (error) {
      this.tracer.report("internal", "Could not record a span; it was dropped", error);
    } finally {
      this.recorder?.ended(exported);
    }
  }

  private toExportedSpan(outcome: Outcome, endWallMs: number): ExportedSpan {
    const { captureContent, mask, maxPayloadBytes } = this.tracer.config;

    const span: ExportedSpan = {
      traceId: this.traceId,
      spanId: this.spanId,
      name: spanNameText(this.name),
      kind: this.kind,
      status: outcome.ok ? "ok" : "error",
      startTime: toIsoString(this.startWallMs),
      endTime: toIsoString(endWallMs),
      sequence: this.sequence,
    };
    if (this.parentSpanId !== undefined) {
      span.parentSpanId = this.parentSpanId;
    }

    const truncatedFields: string[] = [];
    let outputSource = captureContent && this.outputSetByUser ? "set_output" : undefined;
    if (captureContent) {
      let output = this.output?.payload;
      if (this.output === undefined && outcome.ok) {
        output = serializePayload(outcome.value, maxPayloadBytes, mask);
        if (outcome.unread !== undefined && (output === undefined || isBlank(output.value))) {
          output = undefined;
          outputSource = outcome.unread;
        }
      }
      for (const [field, payload] of [
        ["input", this.inputPayload],
        ["output", output],
      ] as const) {
        if (payload !== undefined) {
          span[field] = payload.value;
          if (payload.truncated) {
            truncatedFields.push(field);
          }
        }
      }
    }

    if (!outcome.ok) {
      span.error = describeError(outcome.error, mask);
    }

    const model = clampLabel(this.model);
    if (model !== undefined) {
      span.model = model;
    }
    const provider = clampLabel(this.provider);
    if (provider !== undefined) {
      span.provider = provider;
    }
    const inputTokens = clampTokenCount(this.usage.inputTokens);
    if (inputTokens !== undefined) {
      span.inputTokens = inputTokens;
    }
    const outputTokens = clampTokenCount(this.usage.outputTokens);
    if (outputTokens !== undefined) {
      span.outputTokens = outputTokens;
    }
    const costUsd = clampCostUsd(this.usage.costUsd);
    if (costUsd !== undefined) {
      span.costUsd = costUsd;
    }

    let attributes: JsonObject = {};
    if (Object.keys(this.attributes).length > 0) {
      const payload = serializePayload(this.attributes, maxPayloadBytes, mask);
      if (payload !== undefined && isRecord(payload.value)) {
        attributes = payload.value as JsonObject;
        if (payload.truncated) {
          truncatedFields.push("attributes");
        }
      }
    }
    const entries = Object.entries(attributes);
    const dropped = entries.length - MAX_SPAN_ATTRIBUTES;
    if (dropped > 0) {
      attributes = Object.fromEntries(entries.slice(0, MAX_SPAN_ATTRIBUTES));
    }
    Object.assign(attributes, this.sdkAttributes);
    for (const [key, payload] of this.contentAttributes) {
      attributes[key] = payload.value;
      if (payload.truncated) {
        truncatedFields.push(key);
      }
    }
    if (dropped > 0) {
      attributes[DROPPED_ATTRIBUTES_ATTRIBUTE] = dropped;
    }
    if (outputSource !== undefined) {
      attributes[OUTPUT_SOURCE_ATTRIBUTE] = outputSource;
    }
    if (truncatedFields.length > 0) {
      attributes[TRUNCATED_FIELDS_ATTRIBUTE] = truncatedFields;
    }
    if (Object.keys(attributes).length > 0) {
      span.attributes = attributes;
    }

    return span;
  }
}

/**
 * A storable copy of the value: strings sanitized and cut to MAX_LABEL_LENGTH,
 * and numbers JSON cannot hold turned into null.
 */
function cleanSdkValue(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return clampText(value, MAX_LABEL_LENGTH);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map(cleanSdkValue);
  }
  if (value !== null && typeof value === "object") {
    const clean: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      clean[clampText(key, MAX_LABEL_LENGTH)] = cleanSdkValue(item);
    }
    return clean;
  }
  return value;
}

/**
 * A value as the span records it, cut to the size limit, taken now: a call's
 * input when it starts, a setOutput value when it is set. Never throws: a
 * value that cannot be read is reported and recorded as none.
 */
function snapshotPayload(
  tracer: Tracer,
  value: unknown,
  field: string,
  maxBytes = tracer.config.maxPayloadBytes,
): Payload | undefined {
  try {
    return serializePayload(value, maxBytes, tracer.config.mask);
  } catch (error) {
    tracer.report("internal", `Could not serialize a span ${field}; it is recorded without one`, error);
    return undefined;
  }
}

/**
 * The replay running in this async context, whichever client runs it. A
 * tracer's own replayScope is seen only by that tracer, so this is how
 * another client's spans are noticed: an agent traced with its module's
 * client, replayed by a new one, makes all its calls live.
 */
const activeReplay = new AsyncLocalStorage<{ tracer: WeakRef<Tracer>; session: ReplaySession }>();

/** The part of a Reincarn8 the LLM wrappers build on. */
export class Tracer {
  readonly storage = new AsyncLocalStorage<SpanContext>();
  /** False when disabled, and from shutdown() on. */
  recording: boolean;
  /**
   * r8.replay calls in progress. While it is 0, replay costs every span one
   * comparison; the replay scope below is read only when it is not.
   */
  activeReplays = 0;
  /** The r8.replay whose function is running, until its root span claims it. */
  private readonly replayScope = new AsyncLocalStorage<ReplaySession>();
  /** r8.record calls in progress, until every span of their trace ended. */
  private activeRecordings = 0;
  /** The r8.record whose function is running, until its root span claims it. */
  private readonly recordScope = new AsyncLocalStorage<TraceRecorder>();

  constructor(
    readonly config: ResolvedConfig,
    readonly report: Report,
    readonly exporter: Exporter | undefined,
    readonly random: RandomBytes | undefined,
    private readonly cassetteFetch?: CassetteFetch,
    private readonly jitter: () => number = Math.random,
  ) {
    this.recording = config.enabled && exporter !== undefined;
    this.disabledNotice = config.disabledNotice;
  }

  /** enabled: false's notice, until the first use outside r8.record and r8.replay reports it. */
  private disabledNotice: string | undefined;

  /**
   * Whether spans are made at all: recording, or inside r8.replay or
   * r8.record. Asked before every traced call, so a false answer is where
   * enabled: false's notice is reported, once.
   */
  get active(): boolean {
    const active = this.recording || this.activeReplays > 0 || this.activeRecordings > 0;
    if (!active) {
      this.reportDisabled();
    }
    return active;
  }

  private reportDisabled(): void {
    const notice = this.disabledNotice;
    if (notice !== undefined) {
      this.disabledNotice = undefined;
      this.report("disabled", notice);
    }
  }

  get captureContent(): boolean {
    return this.config.captureContent;
  }

  /**
   * A new span, or undefined if nothing is recorded. In a replay, spans are
   * made even when nothing is sent, so they can be matched to the
   * recording. Never throws.
   */
  startSpan(request: StartSpanRequest): RecordingSpan | undefined {
    const running = activeReplay.getStore();
    const replaying = running?.tracer.deref();
    if (running !== undefined && replaying !== this) {
      this.noteOtherClient(running.session, request, replaying);
    }
    if (!this.active) {
      return undefined;
    }
    try {
      const parent = request.newTrace ? undefined : this.storage.getStore();
      if (parent !== undefined) {
        return this.recording || parent.trace.replay !== undefined || parent.trace.recorder !== undefined
          ? this.createSpan(request, parent.trace, parent.span)
          : undefined;
      }

      const traceId = newTraceId(this.random);
      let replay = this.activeReplays > 0 ? this.replayScope.getStore() : undefined;
      if (replay !== undefined && !replay.claimRoot(spanNameText(request.name), traceId)) {
        replay = undefined; // A second trace in the replay: recorded as a normal one.
      }
      let recorder = this.activeRecordings > 0 ? this.recordScope.getStore() : undefined;
      if (recorder !== undefined && !recorder.claim(traceId)) {
        recorder = undefined; // A second trace in the recording: recorded as a normal one.
      }
      if (replay === undefined && recorder === undefined && !this.recording) {
        // A trace outside the r8.record or r8.replay in progress.
        this.reportDisabled();
        return undefined;
      }
      const trace: TraceState = {
        traceId,
        nextSequence: 0,
        wallAnchorMs: this.config.clock.now(),
        monotonicAnchorMs: this.config.monotonicNow(),
        replay,
        recorder,
      };
      return this.createSpan(request, trace, undefined);
    } catch (error) {
      this.report("internal", "Could not start a span; the function runs untraced", error);
      return undefined;
    }
  }

  private createSpan(request: StartSpanRequest, trace: TraceState, parent: RecordingSpan | undefined): RecordingSpan {
    // Its input is serialized here, before the function runs.
    const span = new RecordingSpan(this, request, trace, parent);
    if (trace.replay !== undefined) {
      span.replay = trace.replay.attach(
        span.spanId,
        parent?.spanId,
        {
          name: spanNameText(request.name),
          kind: request.kind,
          input: span.inputPayload,
          replay: request.replay,
          canServe: request.canServe === true,
        },
        parent?.replay,
        span,
      );
    }
    return span;
  }

  /**
   * Runs fn inside a new span and returns exactly what fn returns: the
   * same value, the same promise object (never a wrapper), the same thrown
   * error. A promise is observed with then() and the span ends when it
   * settles. This and the LLM wrappers are the only places that call user
   * functions, and the two places replay hooks into: in a replay, a call
   * may be served from the recording, or refused, without calling fn.
   */
  run<T>(request: StartSpanRequest, fn: (span: SpanHandle) => T): T {
    const span = this.startSpan(request);
    if (span === undefined) {
      return fn(NOOP_SPAN_HANDLE);
    }
    const replay = span.replay;
    if (replay !== undefined && replay.action !== "run") {
      return this.settleWithoutRunning(span, replay, request.returnsPromise === true) as T;
    }

    let result: T;
    try {
      result = this.storage.run(span.context, fn, span.handle);
    } catch (error) {
      span.end({ ok: false, error });
      throw error;
    }

    if (request.endSpan === undefined) {
      this.endWhenSettled(span, result, true);
    } else {
      try {
        request.endSpan(span, result);
      } catch (error) {
        this.report("internal", "Could not follow a returned result; its span ends now", error);
        this.endWhenSettled(span, result, true);
      }
    }
    return result;
  }

  /**
   * Ends `span` now, or when `result` settles if it is a thenable.
   * `callerReads`: the caller gets the result itself, so one it can iterate
   * is read there, out of the span's sight, and recorded as unread.
   */
  endWhenSettled(span: RecordingSpan, result: unknown, callerReads = false): void {
    const end = (value: unknown) =>
      span.end({ ok: true, value, unread: callerReads ? iterableKind(value) : undefined });
    let then: unknown;
    if ((typeof result === "object" && result !== null) || typeof result === "function") {
      then = safeGet(result, "then");
    }
    if (typeof then !== "function") {
      end(result);
      return;
    }

    try {
      // Our handlers never throw, so the promise then() returns always
      // fulfills: observing adds no unhandled rejection.
      Reflect.apply(then, result, [
        end,
        (error: unknown) => span.end({ ok: false, error }),
      ]);
    } catch (error) {
      this.report("internal", "Could not observe a returned promise; its span has no output", error);
      span.end({ ok: true, value: undefined });
    }
  }

  /**
   * Ends a replayed span whose function is not called, and returns what the
   * call returns instead: the recorded result (served), or the recorded or
   * replay error, thrown or as a rejected promise.
   */
  settleWithoutRunning(span: RecordingSpan, replay: SpanReplay, returnsPromise: boolean): unknown {
    let outcome: { ok: true; value: unknown } | { ok: false; error: unknown };
    if (replay.action === "serve" && replay.source !== undefined) {
      const { model, provider } = replay.source.span;
      span.setModel(model ?? undefined, provider ?? undefined);
      outcome = replay.session.servedOutcome(replay.source);
    } else {
      outcome = { ok: false, error: replay.error ?? new Error("reincarn8: replay refused this call") };
    }
    span.end(outcome);
    if (outcome.ok) {
      return returnsPromise ? Promise.resolve(outcome.value) : outcome.value;
    }
    if (returnsPromise) {
      return Promise.reject(outcome.error);
    }
    throw outcome.error;
  }

  /** This tracer's span active in the current async context, if any. */
  activeSpan(): RecordingSpan | undefined {
    return this.storage.getStore()?.span;
  }

  /** The server to download cassettes from, if the SDK can reach one. */
  private server(): { baseUrl: string; apiKey: string } | undefined {
    const { enabled, endpoint, apiKey } = this.config;
    return enabled && endpoint !== "" ? { baseUrl: endpoint.replace(/\/v1\/spans$/, ""), apiKey } : undefined;
  }

  /** r8.score, for a run this client or another sent. */
  async score(traceId: string, score: Score): Promise<boolean> {
    const server = this.server();
    const { fetch, clock, mask } = this.config;
    if (server === undefined || fetch === undefined || traceId === INVALID_TRACE_ID) {
      this.reportDisabled();
      return false;
    }
    // The server scores only a run it has.
    await this.exporter?.flush();
    return sendScore(traceId, score, { ...server, fetch, clock, mask, report: this.report, random: this.jitter });
  }

  /** Whether r8.replay (or cassetteTest, which runs one) is running in this async context. */
  inReplay(): boolean {
    if (this.activeReplays <= 0) {
      return false;
    }
    const trace = this.storage.getStore()?.trace;
    return trace !== undefined ? trace.replay !== undefined : this.replayScope.getStore() !== undefined;
  }

  /** Whether r8.replay or r8.record is running in this async context. */
  private nested(): boolean {
    const trace = this.storage.getStore()?.trace;
    return (
      this.replayScope.getStore() !== undefined ||
      this.recordScope.getStore() !== undefined ||
      trace?.replay !== undefined ||
      trace?.recorder !== undefined
    );
  }

  /** r8.record: see Reincarn8.record. Rejects only with ReplaySetupError. */
  async record<T>(fn: unknown): Promise<RecordResult<Awaited<T>>> {
    if (typeof fn !== "function") {
      throw new ReplaySetupError("invalid_options", "r8.record: the argument must be the function to record");
    }
    if (this.nested()) {
      throw new ReplaySetupError("nested_replay", "r8.record cannot run inside r8.replay or another r8.record");
    }
    const recorder = new TraceRecorder();
    const run = fn as () => T | Promise<T>;
    let outcome: RecordResult<Awaited<T>>["outcome"];
    this.activeRecordings += 1;
    try {
      try {
        // Outside any span of the caller's: the first span fn starts is the
        // recorded trace's root.
        outcome = { ok: true, value: await this.storage.exit(() => this.recordScope.run(recorder, run)) };
      } catch (error) {
        outcome = { ok: false, error };
      }
      // A span can outlive fn (a stream read later): the cassette waits for it.
      await recorder.idle();
    } finally {
      this.activeRecordings -= 1;
    }
    const cassette = recorder.cassette(new Date(this.config.clock.now()));
    if (cassette === undefined || recorder.traceId === undefined) {
      throw new ReplaySetupError("invalid_cassette", `r8.record: ${nothingRecordedMessage()}`);
    }
    return { cassette, traceId: recorder.traceId, outcome };
  }

  /** The recording to replay: `cassette` checked, or trace `sourceTraceId` downloaded. */
  async sourceCassette(sourceTraceId: string | undefined, cassette: unknown): Promise<Cassette> {
    if ((sourceTraceId === undefined) === (cassette === undefined)) {
      throw new ReplaySetupError("invalid_options", "r8.findBreak: pass exactly one of sourceTraceId and cassette");
    }
    if (sourceTraceId === undefined) {
      return validateCassette(cassette);
    }
    if (!isTraceId(sourceTraceId)) {
      throw new ReplaySetupError("invalid_options", "r8.findBreak: sourceTraceId must be a trace ID: 32 lowercase hex characters");
    }
    return fetchCassette(this.server(), sourceTraceId, this.cassetteFetch);
  }

  /** For findBreak: sends an attempt's replay trace before the next attempt. */
  flushAttempt(timeoutMs: number): Promise<boolean> {
    return this.exporter?.flush(timeoutMs) ?? Promise.resolve(true);
  }

  /** r8.findBreak: see Reincarn8.findBreak. */
  findBreak<T>(options: FindBreakOptions<T>): Promise<FindBreakResult> {
    if (this.nested()) {
      return Promise.reject(new ReplaySetupError("nested_replay", "r8.findBreak cannot run inside r8.replay or r8.record"));
    }
    return findBreak(this, options, () => new Date(this.config.clock.now()));
  }

  /**
   * r8.replay: see Reincarn8.replay. Rejects only with ReplaySetupError,
   * before fn runs. With a recorder (cassetteTest), the replay trace is also
   * collected, as r8.record collects one.
   */
  /**
   * Tells the replay another client runs that this one opened a root span
   * outside it, and warns through the replaying client's logger: the one the
   * user is watching. Never throws.
   */
  private noteOtherClient(session: ReplaySession, request: StartSpanRequest, replaying: Tracer | undefined): void {
    try {
      if (this.storage.getStore() !== undefined || this.replayScope.getStore() !== undefined) {
        return;
      }
      const name = spanNameText(request.name);
      if (session.noteOtherClient(request.kind, name)) {
        (replaying ?? this).report(
          "other_client",
          `The ${request.kind} span ${JSON.stringify(name)} was opened by a different Reincarn8 client than the one` +
            " replaying: it runs live, and this replay serves none of its calls",
        );
      }
    } catch (error) {
      this.report("internal", "Could not check the span against the replay in progress", error);
    }
  }

  async replay<T>(options: unknown, fn: unknown, recorder?: TraceRecorder): Promise<ReplayResult<Awaited<T>>> {
    if (this.nested()) {
      throw new ReplaySetupError("nested_replay", "r8.replay cannot run inside another replay or r8.record");
    }
    const settings = readReplayOptions(options, fn);
    const cassette =
      settings.sourceTraceId === undefined
        ? validateCassette(settings.cassette)
        : await fetchCassette(this.server(), settings.sourceTraceId, this.cassetteFetch);
    const session = new ReplaySession(cassette, settings.fromSpanId, {
      liveTools: settings.liveTools,
      onDivergence: settings.onDivergence,
      captureContent: this.config.captureContent,
    });

    const fnToRun = fn as () => T | Promise<T>;
    const run = recorder === undefined ? fnToRun : () => this.recordScope.run(recorder, fnToRun);
    let outcome: ReplayResult<Awaited<T>>["outcome"];
    this.activeReplays += 1;
    if (recorder !== undefined) {
      this.activeRecordings += 1;
    }
    try {
      // Outside any span of the caller's: the first span fn starts is the
      // replay's root, even when r8.replay is called inside a trace.
      const marker = { tracer: new WeakRef<Tracer>(this), session };
      outcome = {
        ok: true,
        value: await activeReplay.run(marker, () => this.storage.exit(() => this.replayScope.run(session, run))),
      };
    } catch (error) {
      outcome = { ok: false, error };
    } finally {
      this.activeReplays -= 1;
    }
    if (recorder !== undefined) {
      try {
        await recorder.idle();
      } finally {
        this.activeRecordings -= 1;
      }
    }
    return session.finish(outcome, INVALID_TRACE_ID);
  }
}

function readSpanOptions(raw: unknown): SpanOptions {
  return isRecord(raw) ? raw : {};
}

function readKind(raw: unknown, fallback: SpanKind): SpanKind {
  return SPAN_KINDS.find((kind) => kind === raw) ?? fallback;
}

function readReplayChoice(raw: unknown): "cache" | "rerun" | undefined {
  return raw === "cache" || raw === "rerun" ? raw : undefined;
}

/** (name, fn) or (name, options, fn). */
function splitArguments(
  optionsOrFn: unknown,
  maybeFn: unknown,
): { options: SpanOptions; fn: unknown } {
  return typeof optionsOrFn === "function"
    ? { options: {}, fn: optionsOrFn }
    : { options: readSpanOptions(optionsOrFn), fn: maybeFn };
}

/** Shared with the SDK's other build in this process, if one is loaded (see shared-state.ts). */
const state = sharedState();

/** The Tracer behind a Reincarn8, for the LLM wrappers: one this build or the other created. */
export function tracerOf(reincarn8: Reincarn8): Tracer | undefined {
  return state.tracers.get(reincarn8);
}

/** The most recently created Reincarn8's Tracer, by either build: the wrappers' default. */
export function getDefaultTracer(): Tracer | undefined {
  return state.defaultTracer;
}

/** Test seams that are not part of the public options. */
export interface TracerDeps {
  env?: Environment;
  random?: RandomBytes;
  /** Backoff jitter in [0, 1). */
  jitter?: () => number;
  onBeforeExit?: (listener: () => void) => () => void;
  /** Replaces the monotonic clock, to test it apart from the wall clock. */
  monotonicNow?: () => number;
  /** Downloads cassettes for r8.replay; defaults to the global fetch. */
  fetchCassette?: CassetteFetch;
}

function buildTracer(options: Reincarn8Options, deps: TracerDeps): Tracer {
  const report = createReport(options.logger);
  const env = deps.env ?? (typeof process === "undefined" ? {} : process.env);
  const resolved = resolveConfig(options, env, report);
  const config =
    deps.monotonicNow === undefined ? resolved : { ...resolved, monotonicNow: deps.monotonicNow };

  let exporter: Exporter | undefined;
  if (config.enabled && config.fetch !== undefined) {
    exporter = createExporter(config, {
      fetch: config.fetch,
      clock: config.clock,
      report,
      random: deps.jitter,
      onBeforeExit: deps.onBeforeExit,
    });
  }
  return new Tracer(config, report, exporter, deps.random, deps.fetchCassette, deps.jitter);
}

/** createReincarn8 with test seams; the public one passes none. */
export function createReincarn8With(options: Reincarn8Options, deps: TracerDeps): Reincarn8 {
  let tracer: Tracer;
  try {
    tracer = buildTracer(isRecord(options) ? options : {}, deps);
  } catch (error) {
    // Unreachable in practice; if it happens, run user code untraced.
    const report = createReport(undefined);
    report("internal", "Reincarn8 could not start and records nothing", error);
    tracer = buildTracer({ enabled: false, logger: () => {} }, deps);
  }

  const traceOrSpan = (newTrace: boolean, defaultKind: SpanKind) =>
    function (name: string, optionsOrFn: unknown, maybeFn?: unknown): Promise<unknown> {
      const { options, fn } = splitArguments(optionsOrFn, maybeFn);
      if (typeof fn !== "function") {
        return Promise.reject(
          new TypeError(`reincarn8: ${newTrace ? "trace" : "span"}() needs a function to run`),
        );
      }
      const request: StartSpanRequest = {
        name,
        kind: readKind(options.kind, defaultKind),
        attributes: options.attributes,
        newTrace,
        replay: readReplayChoice(options.replay),
        canServe: true,
      };
      if (hasOwn(options, "input")) {
        request.input = { value: options.input };
      }
      // A synchronous throw becomes a rejection; a returned promise is
      // adopted, so the caller sees its value or the same error.
      return new Promise((resolve) => {
        resolve(tracer.run(request, fn as (span: SpanHandle) => unknown));
      });
    };

  const reincarn8: Reincarn8 = {
    trace: traceOrSpan(true, "agent") as Reincarn8["trace"],
    span: traceOrSpan(false, "function") as Reincarn8["span"],

    wrap<A extends unknown[], R>(fn: (...args: A) => R, options?: WrapOptions) {
      if (typeof fn !== "function") {
        return fn;
      }
      const wrapOptions: WrapOptions = isRecord(options) ? options : {};
      const name = wrapOptions.name ?? (fn.name || "anonymous");
      const kind = readKind(wrapOptions.kind, "function");
      const replay = readReplayChoice(wrapOptions.replay);
      const returnsPromise = isAsyncFunction(fn);

      const wrapped = function (this: unknown, ...args: A): R {
        return tracer.run(
          {
            name,
            kind,
            input: { value: args },
            attributes: wrapOptions.attributes,
            newTrace: false,
            replay,
            returnsPromise,
            canServe: true,
          },
          () => Reflect.apply(fn, this, args) as R,
        );
      };
      try {
        Object.defineProperty(wrapped, "name", { value: fn.name, configurable: true });
        Object.defineProperty(wrapped, "length", { value: fn.length, configurable: true });
      } catch {
        // Cosmetic only.
      }
      return wrapped;
    },

    flush(timeoutMs?: number) {
      return tracer.exporter?.flush(timeoutMs) ?? Promise.resolve(true);
    },

    shutdown(timeoutMs?: number) {
      tracer.recording = false;
      return tracer.exporter?.shutdown(timeoutMs) ?? Promise.resolve(true);
    },

    stats(): Reincarn8Stats {
      return tracer.exporter?.stats() ?? { queuedSpans: 0, exportedSpans: 0, droppedSpans: 0 };
    },

    score(traceId: string, score: Score) {
      return tracer.score(traceId, score);
    },

    replay<T>(options: ReplayOptions, fn: () => T | Promise<T>): Promise<ReplayResult<Awaited<T>>> {
      return tracer.replay<T>(options, fn);
    },

    record<T>(fn: () => T | Promise<T>): Promise<RecordResult<Awaited<T>>> {
      return tracer.record<T>(fn);
    },

    findBreak<T>(options: FindBreakOptions<T>): Promise<FindBreakResult> {
      return tracer.findBreak<T>(options);
    },
  };

  state.tracers.set(reincarn8, tracer);
  state.defaultTracer = tracer;
  return reincarn8;
}

/**
 * Creates the SDK. Never throws: without an API key, or with
 * `enabled: false`, it warns once and every method does nothing beyond
 * running the functions it is given.
 */
export function createReincarn8(options: Reincarn8Options = {}): Reincarn8 {
  return createReincarn8With(options, {});
}
