import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { isApiError } from "../api/client";
import { useReplays, useTraceOutline } from "../api/queries";
import type { ReplayOf, TraceOutline } from "../api/types";
import { BackToTree } from "../components/BackToTree";
import { CopyButton } from "../components/CopyButton";
import { Cost, UnpricedCalls } from "../components/Cost";
import { DeleteRun } from "../components/DeleteRun";
import { ReplayBadge } from "../components/DiffBadges";
import { ErrorState } from "../components/ErrorState";
import { HAS_SERVER, replaysStartOpen, TraceGuide } from "../components/Extras";
import { MakeTestButton, MakeTestUnavailable } from "../components/MakeTestPanel";
import { useVerdict, VerdictButtons, VerdictDetails } from "../components/RunVerdict";
import { ScoreBadge } from "../components/ScoreBadge";
import { ShareRun } from "../components/ShareRun";
import { SignalsStrip } from "../components/SignalsStrip";
import { SpanPanel } from "../components/SpanPanel";
import { SpanTree, type ScrollTarget } from "../components/SpanTree";
import { StatusBadge } from "../components/StatusBadge";
import { useOtherProject } from "../connection/run-project";
import { bringIntoView, useDetailsInView } from "../lib/details-in-view";
import { formatDuration, formatTimestamp, formatTokenPair } from "../lib/format";
import { LIST_PATH } from "../lib/list-path";
import { tracePageName, usePageTitle } from "../lib/page-title";
import { replayPlan } from "../lib/replay";
import { unpricedCallIds } from "../lib/costNotes";
import { diffPath } from "../lib/traces";
import { ancestorIds, findSpan, firstError, firstInTreeOrder, flattenTree, indexSpans } from "../lib/tree";
import { timeWindow } from "../lib/waterfall";

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-gray-500 dark:text-gray-400">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function TraceDetailPage() {
  const { traceId = "" } = useParams();
  const outline = useTraceOutline(traceId);
  // Asked for together with the outline, not after it, so that the list of
  // replays above the tree moves it as little as can be. A server's trace
  // does not wait for the list. The demo's does: its runs are at hand, and
  // its guide comes with the list, so the page shows whole.
  const replays = useReplays(traceId);
  const looking = useOtherProject(traceId, isApiError(outline.error, "not_found"));
  usePageTitle(
    outline.data !== undefined
      ? tracePageName(outline.data.trace)
      : !outline.isError || looking
        ? null
        : isApiError(outline.error, "not_found")
          ? "Trace not found"
          : "Could not load this trace",
  );

  if (outline.isPending || looking || (!HAS_SERVER && replays.isPending)) {
    return (
      <p role="status" className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
        Loading trace…
      </p>
    );
  }
  if (outline.isError) {
    return (
      <div className="mx-auto max-w-xl space-y-4 py-8">
        <ErrorState
          title={isApiError(outline.error, "not_found") ? "Trace not found" : "Could not load this trace"}
          error={outline.error}
          what="This trace"
          onRetry={isApiError(outline.error, "not_found") ? undefined : () => void outline.refetch()}
        />
        <Link to={LIST_PATH} className="key">
          Back to all traces
        </Link>
      </div>
    );
  }
  return (
    <TraceView
      key={traceId}
      outline={outline.data}
      refreshing={outline.isFetching}
      onRefresh={() => void outline.refetch()}
    />
  );
}

interface TraceViewProps {
  outline: TraceOutline;
  refreshing?: boolean;
  onRefresh?(): void;
  /** For someone who has a link to this run and nothing else: to read, without what leads to other runs or needs an account or a key. */
  shared?: boolean;
}

const linkClass = "text-indigo-600 underline dark:text-indigo-400";

/** One line, cut rather than wrapped. The padding, taken back by the margin, leaves room for a link's focus ring. */
const cutLineClass = "-m-1 truncate p-1";

/**
 * On a replay: where it came from, named from the source trace's outline
 * (cached, and without payloads), and a link to compare the two.
 */
function ReplayBanner({ traceId, replayOf }: { traceId: string; replayOf: ReplayOf }) {
  const source = useTraceOutline(replayOf.traceId);
  const missing = source.isError && isApiError(source.error, "not_found");
  const fromSpanId = replayOf.spanId;
  const span =
    source.data === undefined || fromSpanId === null
      ? null
      : findSpan([...source.data.spans, ...source.data.orphans], fromSpanId);
  const sourceName = source.data?.trace.name ?? null;
  // The ids show until the source arrives, then the names. Each half has a line of its own that is cut rather
  // than wrapped, so the banner's height does not depend on them and the tree below stays where it is.
  const sourceLink = (
    <Link to={`/traces/${replayOf.traceId}`} title={sourceName ?? undefined} className={linkClass}>
      {sourceName ?? <code className="text-xs">{replayOf.traceId}</code>}
    </Link>
  );

  return (
    <div
      role="note"
      aria-label="Replay"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-950 sm:flex-nowrap dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-100"
    >
      <ReplayBadge />
      {missing ? (
        <p className="min-w-0 break-words">
          {fromSpanId === null ? "A full replay of trace " : "Replay of trace "}
          <code className="text-xs">{replayOf.traceId}</code>
          {fromSpanId === null ? (
            ""
          ) : (
            <>
              {" "}
              from span <code className="text-xs">{fromSpanId}</code>
            </>
          )}
          . This server does not have that trace: it may have been deleted.
        </p>
      ) : (
        <>
          <p className="flex min-w-0 grow basis-[calc(100%-5rem)] flex-col sm:basis-0 lg:flex-row lg:gap-x-1">
            {fromSpanId === null ? (
              <>
                <span className={cutLineClass}>A full replay of {sourceLink}:</span>{" "}
                <span className="lg:shrink-0">its calls are served from the recording</span>
              </>
            ) : (
              <>
                <span className={cutLineClass}>Replay of {sourceLink}</span>{" "}
                <span className={cutLineClass}>
                  from{" "}
                  <Link to={`/traces/${replayOf.traceId}?span=${fromSpanId}`} title={span?.name} className={linkClass}>
                    {span?.name ?? <code className="text-xs">{fromSpanId}</code>}
                  </Link>
                </span>
              </>
            )}
          </p>
          <Link
            to={diffPath(replayOf.traceId, traceId)}
            className="key go ml-auto shrink-0"
          >
            Compare with source
          </Link>
        </>
      )}
    </div>
  );
}

/** On any trace: the replays recorded from it, newest first, each with a Compare link. */
function ReplayList({ traceId }: { traceId: string }) {
  const replays = useReplays(traceId);
  const [open, setOpen] = useState(replaysStartOpen);
  const listId = useId();
  if (!replays.isSuccess || replays.data.traces.length === 0) {
    return null;
  }
  const { traces, nextCursor } = replays.data;
  const count = nextCursor === null ? String(traces.length) : `${traces.length}+`;

  return (
    <div className="text-sm">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((current) => !current)}
        className="key"
      >
        <span aria-hidden="true">{open ? "▾ " : "▸ "}</span>
        Replays ({count})
      </button>
      {open && (
        <ul
          id={listId}
          aria-label="Replays of this trace"
          className="mt-2 max-h-48 divide-y divide-gray-100 overflow-auto rounded-lg border border-gray-200 dark:divide-gray-800 dark:border-gray-800"
        >
          {traces.map((replay) => (
            <li key={replay.traceId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5">
              <StatusBadge status={replay.status} />
              {replay.score != null && <ScoreBadge score={replay.score} />}
              <Link to={`/traces/${replay.traceId}`} className={linkClass}>
                <time dateTime={replay.startTime}>{formatTimestamp(replay.startTime)}</time>
              </Link>
              <code className="text-xs text-gray-500 dark:text-gray-400">{replay.traceId}</code>
              <Link to={diffPath(traceId, replay.traceId)} className={`ml-auto ${linkClass}`}>
                Compare
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function TraceView({ outline, refreshing = false, onRefresh, shared = false }: TraceViewProps) {
  const { trace, spans, orphans } = outline;
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedId = searchParams.get("span");

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [activeId, setActiveId] = useState<string | null>(selectedId);
  const [scrollTarget, setScrollTarget] = useState<ScrollTarget | null>(() =>
    selectedId === null ? null : { spanId: selectedId, request: 0 },
  );
  const treeRef = useRef<HTMLElement>(null);
  const { panelRef, showDetails } = useDetailsInView(selectedId);
  const testReasonId = useId();
  const verdict = useVerdict(trace, !shared);

  const index = useMemo(() => indexSpans(spans, orphans), [spans, orphans]);
  const rows = useMemo(() => flattenTree(spans, orphans, collapsed), [spans, orphans, collapsed]);
  const timeline = useMemo(() => timeWindow(trace.startTime, trace.endTime), [trace.startTime, trace.endTime]);
  const firstFailed = useMemo(() => firstError(index), [index]);
  // A failed run: jump to where it failed, past failed calls it recovered
  // from (the server's failure point), or to its first failed span from a
  // server before the failure point. A run that finished, with failed spans
  // along the way: to the first of them, with a neutral button, since the
  // run went on.
  const jump = useMemo(() => {
    const point = outline.failureSpanId;
    if (trace.status === "error" && typeof point === "string" && index.has(point)) {
      return { spanId: point, label: "Jump to failure", alarming: true };
    }
    if (firstFailed === null) return null;
    return trace.status === "error"
      ? { spanId: firstFailed.spanId, label: "Jump to first error", alarming: true }
      : { spanId: firstFailed.spanId, label: "Jump to first failed span", alarming: false };
  }, [trace.status, outline.failureSpanId, index, firstFailed]);
  const recoveredIds = useMemo(() => new Set(outline.recoveredSpanIds ?? []), [outline.recoveredSpanIds]);
  const unpricedIds = useMemo(() => unpricedCallIds(spans, orphans), [spans, orphans]);
  const unpriced = useMemo(
    () => firstInTreeOrder(spans, orphans, (span) => unpricedIds.has(span.spanId)),
    [spans, orphans, unpricedIds],
  );
  const selected = selectedId === null ? null : (index.get(selectedId)?.span ?? null);
  const plan = useMemo(
    () => (selected === null || shared ? undefined : replayPlan({ spans, orphans }, selected.spanId)),
    [spans, orphans, selected, shared],
  );
  /** The span whose replay dialog is open. */
  const [replayingFrom, setReplayingFrom] = useState<string | null>(null);

  useEffect(() => {
    if (panelRef.current !== null) {
      panelRef.current.scrollTop = 0;
    }
    // A dialog left by selecting another span, as with the browser's Back,
    // does not open again when its span is selected later.
    setReplayingFrom((current) => (current === selectedId ? current : null));
  }, [selectedId]);

  function select(spanId: string) {
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params);
        next.set("span", spanId);
        return next;
      },
      { replace: true },
    );
  }

  /**
   * Selects a span anywhere in the tree: opens its ancestors, scrolls the
   * tree to it and, unless `focus` is false, moves keyboard focus to the
   * tree with the span as its active row.
   */
  function reveal(spanId: string, focus = true) {
    const ancestors = ancestorIds(index, spanId);
    if (ancestors.some((id) => collapsed.has(id))) {
      setCollapsed((current) => {
        const next = new Set(current);
        for (const id of ancestors) {
          next.delete(id);
        }
        return next;
      });
    }
    select(spanId);
    setActiveId(spanId);
    setScrollTarget((current) => ({ spanId, request: (current?.request ?? 0) + 1, focus }));
  }

  /** Goes to a span from elsewhere on the page: a button or a signal. */
  function jumpTo(spanId: string) {
    reveal(spanId);
    showDetails(spanId);
  }

  function backToTree(spanId: string) {
    reveal(spanId);
    bringIntoView(treeRef.current, "nearest");
  }

  /** Opens the replay dialog for a span, or moves it there, selecting the span behind the dialog. */
  function replayFrom(spanId: string) {
    reveal(spanId, false);
    setReplayingFrom(spanId);
  }

  function toggle(spanId: string, expanded: boolean) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (expanded) {
        next.delete(spanId);
      } else {
        next.add(spanId);
      }
      return next;
    });
    // Collapsing the branch the keyboard is in moves it to the branch's top.
    if (!expanded && activeId !== null && ancestorIds(index, activeId).includes(spanId)) {
      setActiveId(spanId);
    }
  }

  return (
    <div className="flex flex-col gap-3 lg:h-[calc(100dvh-var(--header)-2rem)]">
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {!shared && (
            <Link to={LIST_PATH} className="key">
              ← Traces
            </Link>
          )}
          <h1 className="min-w-0 break-words text-[24px]">
            {trace.name ?? <span className="italic text-gray-500 dark:text-gray-400">(unnamed trace)</span>}
          </h1>
          <StatusBadge status={trace.status} />
          {!shared && <VerdictButtons verdict={verdict} />}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {!shared && <MakeTestButton outline={outline} reasonId={testReasonId} />}
            {jump !== null && (
              <button
                type="button"
                onClick={() => jumpTo(jump.spanId)}
                className={jump.alarming ? "key fail" : "key"}
              >
                {jump.label}
              </button>
            )}
            {HAS_SERVER && onRefresh !== undefined && (
              <button
                type="button"
                onClick={() => {
                  onRefresh();
                  verdict.refresh();
                }}
                disabled={refreshing}
                className="key"
              >
                {refreshing ? "Refreshing…" : "Refresh"}
              </button>
            )}
            {!shared && (
              <>
                <ShareRun traceId={trace.traceId} />
                <DeleteRun traceId={trace.traceId} />
              </>
            )}
          </div>
        </div>
        {!shared && (
          <>
            <MakeTestUnavailable outline={outline} id={testReasonId} className="sm:text-right" />
            <TraceGuide outline={outline} onOpenSpan={jumpTo} onReplayFrom={replayFrom} />
          </>
        )}
        <dl aria-label="Trace summary" className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <Stat label="Started">
            <time dateTime={trace.startTime}>{formatTimestamp(trace.startTime)}</time>
          </Stat>
          <Stat label="Duration">{formatDuration(trace.durationMs)}</Stat>
          <Stat label="Spans">{trace.spanCount.toLocaleString("en-US")}</Stat>
          <Stat label="Errors">
            <span className={trace.errorCount > 0 ? "font-semibold text-red-700 dark:text-red-400" : ""}>
              {trace.errorCount.toLocaleString("en-US")}
            </span>
          </Stat>
          <Stat label="Tokens in / out">{formatTokenPair(trace.inputTokens, trace.outputTokens)}</Stat>
          <Stat label="Cost">
            <Cost usd={trace.costUsd} source={trace.costSource} />
            <UnpricedCalls trace={trace} onJump={unpriced === null ? undefined : () => jumpTo(unpriced.spanId)} />
          </Stat>
          <Stat label="Trace ID">
            <span className="-my-1 flex items-center gap-2">
              <code className="text-xs">{trace.traceId}</code>
              <CopyButton text={trace.traceId} label="Copy trace ID" />
            </span>
          </Stat>
        </dl>
        {!shared && <VerdictDetails verdict={verdict} />}
        {trace.replayOf !== null &&
          (shared ? (
            <p className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
              <ReplayBadge /> A replay of an earlier run{trace.replayOf.spanId !== null && ", from one of its steps on"}.
            </p>
          ) : (
            <ReplayBanner traceId={trace.traceId} replayOf={trace.replayOf} />
          ))}
        {!shared && <ReplayList traceId={trace.traceId} />}
        {trace.status === "ok" && trace.errorCount > 0 && (
          <p className="text-xs text-gray-600 dark:text-gray-400">
            The run finished, but {trace.errorCount} {trace.errorCount === 1 ? "span" : "spans"} failed along the
            way.
          </p>
        )}
      </header>

      <SignalsStrip signals={outline.signals} onSelect={jumpTo} spanName={(spanId) => index.get(spanId)?.span.name} />
      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section
          ref={treeRef}
          aria-label="Span tree and timeline"
          className="h-[60vh] min-h-0 scroll-mt-[calc(var(--header)+1rem)] overflow-hidden rounded-lg border border-gray-200 lg:h-auto dark:border-gray-800"
        >
          {rows.length === 0 ? (
            <p className="p-4 text-sm text-gray-500 dark:text-gray-400">This trace has no spans yet.</p>
          ) : (
            <SpanTree
              rows={rows}
              timeline={timeline}
              selectedId={selected?.spanId ?? null}
              activeId={activeId}
              scrollTarget={scrollTarget}
              onActiveChange={setActiveId}
              onSelect={(spanId) => {
                select(spanId);
                showDetails(spanId);
              }}
              onToggle={toggle}
              recoveredIds={recoveredIds}
              unpricedIds={unpricedIds}
            />
          )}
        </section>

        <section
          ref={panelRef}
          aria-label="Selected span"
          className={`min-h-0 scroll-mt-[calc(var(--header)+1rem)] overflow-auto rounded-lg border border-gray-200 dark:border-gray-800 ${
            selected === null ? "" : "max-lg:min-h-[calc(100dvh-var(--header)-2rem)]"
          }`}
        >
          {selected !== null && <BackToTree onClick={() => backToTree(selected.spanId)} />}
          {selected !== null ? (
            <SpanPanel
              key={selected.spanId}
              traceId={trace.traceId}
              span={selected}
              replay={
                plan && {
                  plan,
                  open: replayingFrom === selected.spanId,
                  onOpenChange: (open) => setReplayingFrom(open ? selected.spanId : null),
                  onReplayFrom: replayFrom,
                }
              }
              recovered={recoveredIds.has(selected.spanId)}
            />
          ) : (
            <div className="p-4 text-sm text-gray-600 dark:text-gray-400">
              {selectedId !== null ? (
                <p role="alert">
                  This trace has no span <code>{selectedId}</code>. Pick one from the tree.
                </p>
              ) : (
                <p>
                  Select a span to see its input, output, error and attributes. Use the arrow keys in the tree, and
                  Enter to select.
                </p>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
