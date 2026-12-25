import { useState } from "react";
import { Link } from "react-router";

import { useReplays, useTraceOutline } from "../api/queries";
import type { SpanOutlineNode, TraceSummary } from "../api/types";
import type { RecordedReplayProps, TraceGuideProps } from "../components/Extras";
import { diffPath } from "../lib/traces";
import { findSpan } from "../lib/tree";

/** What the demo adds to the viewer's pages (swapped in for components/Extras.tsx by the demo build). */

/** The runs are recorded: there is nothing new to load. */
export const HAS_SERVER: boolean = false;

/** Closed for this visit. In memory, as everything in the demo: it saves nothing. */
let guideClosed = false;

/** For tests: show the guide again. */
export function resetGuide(): void {
  guideClosed = false;
}

/** The guide's last step is about the recorded replay, so the list that has it is open with it. */
export function replaysStartOpen(): boolean {
  return !guideClosed;
}

interface Recorded {
  replay: TraceSummary;
  /** The span it was replayed from. */
  from: SpanOutlineNode;
}

/** The newest recorded replay of a trace from one of its spans, or from `spanId` when there is one. */
function useRecordedReplay(traceId: string, spanId?: string): Recorded | null {
  const replays = useReplays(traceId);
  const outline = useTraceOutline(traceId);
  if (replays.data === undefined || outline.data === undefined) {
    return null;
  }
  const roots = [...outline.data.spans, ...outline.data.orphans];
  const recorded = replays.data.traces.flatMap((replay) => {
    const from = replay.replayOf?.spanId ? findSpan(roots, replay.replayOf.spanId) : null;
    return from === null ? [] : [{ replay, from }];
  });
  return recorded.find(({ from }) => from.spanId === spanId) ?? recorded[0] ?? null;
}

/** "the failed get_weather": the run has a second one, its retry. */
function theSpan(span: SpanOutlineNode): string {
  return `the ${span.status === "error" ? "failed " : ""}${span.name}`;
}

const stepClass =
  "rounded-md border border-indigo-300 bg-white px-2.5 py-1 text-left font-medium hover:bg-indigo-100 dark:border-indigo-700 dark:bg-transparent dark:hover:bg-indigo-900/60";

/**
 * On a run with a recorded replay: the way from its failed step to what the
 * replay changed, in three steps that each do what they say.
 */
export function TraceGuide({ outline, onOpenSpan, onReplayFrom }: TraceGuideProps) {
  const { traceId } = outline.trace;
  const recorded = useRecordedReplay(traceId);
  const [closed, setClosed] = useState(guideClosed);
  if (closed || recorded === null) {
    return null;
  }
  const { from, replay } = recorded;
  const steps = [
    <button key="open" type="button" onClick={() => onOpenSpan(from.spanId)} className={stepClass}>
      Open {theSpan(from)}
    </button>,
    <button key="replay" type="button" onClick={() => onReplayFrom(from.spanId)} className={stepClass}>
      Replay from {from.name}
    </button>,
    <Link key="compare" to={diffPath(traceId, replay.traceId)} className={stepClass}>
      Compare with the recorded replay
    </Link>,
  ];
  return (
    <section
      aria-label="Guide"
      className="flex items-start gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm text-indigo-950 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-100"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2">
        <p className="font-semibold">Try it:</p>
        <ol className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {steps.map((step, index) => (
            <li key={step.key} className="flex items-center gap-1.5">
              <span aria-hidden="true" className="tabular-nums">
                {index + 1}.
              </span>
              {step}
            </li>
          ))}
        </ol>
      </div>
      <button
        type="button"
        aria-label="Close the guide"
        onClick={() => {
          guideClosed = true;
          setClosed(true);
        }}
        className="rounded px-2 py-1 text-lg leading-none hover:bg-indigo-100 dark:hover:bg-indigo-900/60"
      >
        ×
      </button>
    </section>
  );
}

/**
 * The replay the dialog describes cannot run in the demo, but one of this
 * trace is recorded: the way to it, and to what it changed.
 */
export function RecordedReplay({ traceId, span }: RecordedReplayProps) {
  const recorded = useRecordedReplay(traceId, span.spanId);
  if (recorded === null) {
    return null;
  }
  const { from, replay } = recorded;
  return (
    <div
      data-testid="recorded-replay"
      className="mb-3 rounded-md border border-sky-300 bg-sky-50 p-3 text-sm text-sky-950 dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-100"
    >
      <p className="font-semibold">
        {from.spanId === span.spanId
          ? "This replay is already recorded."
          : `A replay of this run from ${theSpan(from)} is already recorded.`}
      </p>
      <p className="mt-2 flex flex-wrap gap-2">
        <Link
          to={diffPath(traceId, replay.traceId)}
          className="rounded-md bg-sky-700 px-3 py-1 font-medium text-white hover:bg-sky-800"
        >
          Compare it with this run
        </Link>
        <Link
          to={`/traces/${replay.traceId}`}
          className="rounded-md border border-sky-400 px-3 py-1 font-medium hover:bg-sky-100 dark:border-sky-700 dark:hover:bg-sky-900/60"
        >
          Open the replay
        </Link>
      </p>
    </div>
  );
}
