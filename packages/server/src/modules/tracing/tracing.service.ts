import { pool } from "../../config/db";
import { breakdownSpanCost, type CostEstimator, type PriceIndex } from "../pricing/estimate";
import { buildCassette } from "./cassette";
import { encodeCursor } from "./cursor";
import { diffTraces } from "./diff";
import { failureOutline } from "./failure-point";
import { signalFacts, traceSignals, type SignalFacts, type SignalSpan } from "./signals";
import { buildSpanTree } from "./trace-tree";
import { unservableReason } from "./unservable";
import { withUsageTotalFlags } from "./usage-totals";
import { createTracingRepository, type TracingRepository } from "./tracing.repo";
import type {
  Cassette,
  IngestResult,
  IngestSpan,
  ProjectId,
  SpanDetail,
  SpanId,
  StoredSpan,
  TraceDetail,
  TraceDiff,
  TraceId,
  TraceListQuery,
  TraceOutline,
  TracePage,
} from "./types";

export interface TracingServiceDeps {
  repository: TracingRepository;
  /**
   * Fills in estimated costs before the spans are stored (docs/COSTS.md).
   * Absent or null: spans keep the costs they report.
   */
  estimateCosts?: CostEstimator | null;
  /**
   * The prices estimateCosts uses (loadPricing builds both), to explain
   * stored estimates on the span endpoint. Absent or null: no breakdown.
   */
  priceIndex?: PriceIndex | null;
}

const defaultDeps: TracingServiceDeps = {
  repository: createTracingRepository(pool),
};

/**
 * Stores a validated batch for `projectId`, with estimated costs filled in
 * when `deps.estimateCosts` is set. Idempotent: spans already stored are
 * counted as duplicates and left unchanged, so SDK retries are safe.
 */
export async function ingestSpans(
  projectId: ProjectId,
  spans: readonly IngestSpan[],
  deps: TracingServiceDeps = defaultDeps,
): Promise<IngestResult> {
  const { estimateCosts } = deps;
  return deps.repository.ingestSpans(projectId, estimateCosts ? estimateCosts(spans) : spans);
}

/**
 * One page of `projectId`'s traces that match `query.filter`, newest
 * first. Fetches one row more than asked for: whether it exists decides if
 * there is a next page, with no COUNT query and no empty last page. The
 * next cursor records the filter, so it only works with the same one.
 */
export async function listTraces(
  projectId: ProjectId,
  query: TraceListQuery,
  deps: TracingServiceDeps = defaultDeps,
): Promise<TracePage> {
  const { limit, filter } = query;
  const rows = await deps.repository.listTraces(projectId, { ...query, limit: limit + 1 });
  const traces = rows.slice(0, limit);
  const last = traces[traces.length - 1];

  return {
    traces,
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeCursor({ startTime: last.startTime, traceId: last.traceId }, filter)
        : null,
  };
}

/** A trace with its span tree, or null if `projectId` has no such trace. */
export async function getTraceDetail(
  projectId: ProjectId,
  traceId: TraceId,
  deps: TracingServiceDeps = defaultDeps,
): Promise<TraceDetail | null> {
  const stored = await deps.repository.getTrace(projectId, traceId);
  if (stored === null) {
    return null;
  }

  const { roots, orphans } = buildSpanTree(withUsageTotalFlags(stored.spans));
  const signals = traceSignals(stored.spans.map((span) => ({ ...signalSpan(span), ...signalFacts(span) })));
  return { trace: stored.trace, spans: roots, orphans, signals, ...failureOutline(stored.spans) };
}

/** The fields of a span the failure signals read, besides its payload facts. */
function signalSpan(span: Omit<SignalSpan, keyof SignalFacts>): Omit<SignalSpan, keyof SignalFacts> {
  const { spanId, parentSpanId, sequence, name, kind, model, status, startTime, endTime, error } = span;
  return { spanId, parentSpanId, sequence, name, kind, model, status, startTime, endTime, error };
}

/**
 * Like getTraceDetail, but without input, output and attributes: what a
 * viewer needs to draw a large trace, whose payloads it then fetches one
 * span at a time.
 */
export async function getTraceOutline(
  projectId: ProjectId,
  traceId: TraceId,
  deps: TracingServiceDeps = defaultDeps,
): Promise<TraceOutline | null> {
  const stored = await deps.repository.getTraceOutline(projectId, traceId);
  if (stored === null) {
    return null;
  }

  const signals = traceSignals(stored.spans.map((span) => ({ ...signalSpan(span), ...span.signalFacts })));
  const contentCaptured = stored.spans.some((span) => span.hasInput || span.hasOutput);
  const { roots, orphans } = buildSpanTree(
    withUsageTotalFlags(
      stored.spans.map(({ signalFacts: _facts, replayAttributes: attributes, ...span }) => {
        const { kind, status, hasOutput } = span;
        const call = { kind, status, attributes, ...(hasOutput ? { output: null } : {}) };
        return { ...span, unservable: unservableReason(call, contentCaptured) };
      }),
    ),
  );
  return { trace: stored.trace, spans: roots, orphans, signals, ...failureOutline(stored.spans) };
}

/**
 * The trace as a cassette for replay, or null if `projectId` has no such
 * trace. Read with the same snapshot query as getTraceDetail. Throws a
 * ConflictError (409) when the trace cannot be replayed: see buildCassette.
 */
export async function getCassette(
  projectId: ProjectId,
  traceId: TraceId,
  deps: TracingServiceDeps = defaultDeps,
  now: () => Date = () => new Date(),
): Promise<Cassette | null> {
  const stored = await deps.repository.getTrace(projectId, traceId);
  return stored === null ? null : buildCassette(stored, now());
}

/** The diff of two traces, or which of them `projectId` does not have. */
export type DiffResult = { ok: true; diff: TraceDiff } | { ok: false; missingTraceId: TraceId };

/**
 * GET /v1/diff: compares `headTraceId` with `baseTraceId`, both read in
 * one snapshot, without their payloads. See diff.ts.
 */
export async function getDiff(
  projectId: ProjectId,
  baseTraceId: TraceId,
  headTraceId: TraceId,
  deps: TracingServiceDeps = defaultDeps,
): Promise<DiffResult> {
  const { base, head } = await deps.repository.getDiffSources(projectId, baseTraceId, headTraceId);
  if (base === null) {
    return { ok: false, missingTraceId: baseTraceId };
  }
  if (head === null) {
    return { ok: false, missingTraceId: headTraceId };
  }
  return { ok: true, diff: diffTraces(base, head) };
}

/** One span with all its fields, or null if `projectId` has no such span in that trace. */
export async function getSpan(
  projectId: ProjectId,
  traceId: TraceId,
  spanId: SpanId,
  deps: TracingServiceDeps = defaultDeps,
): Promise<SpanDetail | null> {
  const span = await deps.repository.getSpan(projectId, traceId, spanId);
  if (span === null) {
    return null;
  }

  return { ...span, durationMs: Date.parse(span.endTime) - Date.parse(span.startTime), ...costBreakdown(span, deps) };
}

/**
 * How a stored estimate was made, from the prices the server has now: only
 * when they give exactly the stored costUsd (both rounded by roundCost),
 * since an estimate is never redone when the prices change (docs/COSTS.md).
 * Nothing for a reported cost or a span without one.
 */
function costBreakdown(
  span: StoredSpan,
  deps: TracingServiceDeps,
): Pick<SpanDetail, "costBreakdown" | "costBreakdownNote"> {
  const index = deps.priceIndex ?? null;
  if (index === null || span.costSource !== "estimated" || span.costUsd === null) {
    return {};
  }
  const breakdown = breakdownSpanCost(index, { ...span, costUsd: null, costSource: null });
  return breakdown !== null && breakdown.costUsd === span.costUsd
    ? { costBreakdown: breakdown }
    : { costBreakdown: null, costBreakdownNote: "prices_changed" };
}
