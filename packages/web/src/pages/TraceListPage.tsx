import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { TRACE_PAGE_SIZE, useTraceList, useTraceListHead, type TraceListFilter } from "../api/queries";
import type { SpanStatus, TraceSummary } from "../api/types";
import { Cost, UnpricedCalls } from "../components/Cost";
import { ReplayBadge } from "../components/DiffBadges";
import { describeError, ErrorState } from "../components/ErrorState";
import { HAS_SERVER } from "../components/Extras";
import { GettingStarted } from "../components/GettingStarted";
import { LimitNotice } from "../components/LimitNotice";
import { MatchLine } from "../components/MatchLine";
import { PageHead } from "../components/PageHead";
import { LoadSampleRuns, OfferSampleRuns, SampleRunsNote } from "../components/SampleRuns";
import { ScoreBadge } from "../components/ScoreBadge";
import { StatusBadge } from "../components/StatusBadge";
import { TimeFilter } from "../components/TimeFilter";
import { useConnection } from "../connection/ConnectionProvider";
import {
  formatDuration,
  formatRelativeTime,
  formatTimestamp,
  formatTokenPair,
} from "../lib/format";
import { usePageTitle } from "../lib/page-title";
import { PATHS } from "../lib/paths";
import { parseScoreFilter } from "../lib/scores";
import { ANY_TIME, boundsOf, readTimeRange, writeTimeRange } from "../lib/time-range";
import { mergeTraces } from "../lib/traces";
import { useKeepScrollPosition } from "../lib/use-keep-scroll-position";
import { useNow } from "../lib/use-now";

const SEARCH_DEBOUNCE_MS = 300;
/** Of `?in=`: the text is looked for in every step, not in the runs' names. */
const INSIDE = "steps";

function parseStatus(value: string | null): SpanStatus | null {
  return value === "ok" || value === "error" ? value : null;
}

/**
 * The search box's text, written to `?q=` once typing pauses. URL changes
 * from elsewhere (back button, a shared link) replace the text, but not the
 * URL updates this hook made itself, which could undo newer keystrokes.
 */
function useDebouncedSearch(
  q: string,
  commit: (value: string) => void,
): [string, (value: string) => void] {
  const [text, setText] = useState(q);
  const committed = useRef(q);
  const commitRef = useRef(commit);
  useLayoutEffect(() => {
    commitRef.current = commit;
  });

  useEffect(() => {
    if (q !== committed.current) {
      committed.current = q;
      setText(q);
    }
  }, [q]);

  useEffect(() => {
    if (text === committed.current) {
      return;
    }
    const timer = setTimeout(() => {
      committed.current = text.trim() === "" ? "" : text;
      commitRef.current(text);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  return [text, setText];
}

const STATUS_OPTIONS: Array<{ value: SpanStatus | null; label: string; hint: string }> = [
  { value: null, label: "All", hint: "Every trace" },
  {
    value: "error",
    label: "Failed",
    hint: "Traces whose root span failed. A run that recovered from a failed step is OK, and its error count shows the failure.",
  },
  { value: "ok", label: "OK", hint: "Traces whose root span succeeded" },
];

/** Whether the list is read as a person with an account, who can make keys. An API key can't. */
function useHasAccount(): boolean {
  const { connection } = useConnection();
  return connection !== null && "projectId" in connection;
}

/** An empty project: for a person with an account, the page with a key and the code; else what to do with the key they have. */
function NoRunsYet() {
  const { connection } = useConnection();
  if (!useHasAccount()) {
    return <GettingStarted baseUrl={connection?.baseUrl ?? window.location.origin} />;
  }
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <h2 className="text-[24px]">No runs here yet</h2>
      <p className="text-gray-600 dark:text-gray-400">They show up as soon as an agent sends one. Turn on Live to watch them come in.</p>
      <Link to={PATHS.start} className="key go mt-1">
        Record your first run
      </Link>
      <p className="mt-3 text-gray-600 dark:text-gray-400">No agent at hand? Look around in four sample runs first.</p>
      <LoadSampleRuns />
    </div>
  );
}

export function TraceListPage() {
  usePageTitle("Traces");
  const [searchParams, setSearchParams] = useSearchParams();
  const status = parseStatus(searchParams.get("status"));
  const q = searchParams.get("q") ?? "";
  const inside = searchParams.get("in") === INSIDE;
  const score = parseScoreFilter(searchParams.get("score"));
  const { since, from, to } = readTimeRange(searchParams);
  const range = useMemo(() => ({ since, from, to }), [since, from, to]);
  // "The last hour" is counted once, or the pages of one list would each have another.
  const bounds = useMemo(() => boundsOf(range, Date.now()), [range]);
  const filter = useMemo<TraceListFilter>(() => ({ status, q: q.trim(), inside, score, ...bounds }), [status, q, inside, score, bounds]);
  const searchingInside = inside && filter.q !== "";
  const filtered = filter.status !== null || score !== null || filter.q !== "" || bounds.from !== null || bounds.to !== null;
  const [turnedLive, setLive] = useState(false);
  // New runs are looked for every few seconds, which is too often to read through all of them.
  const live = turnedLive && !searchingInside;
  const searchId = useId();

  // The parameters as last written, which can be newer than the last render.
  // setSearchParams hands an updater function the rendered ones, so a status
  // clicked just after the search was written would drop the search.
  const latestParams = useRef(searchParams);
  useLayoutEffect(() => {
    latestParams.current = searchParams;
  }, [searchParams]);

  function updateParams(change: (params: URLSearchParams) => void) {
    const next = new URLSearchParams(latestParams.current);
    change(next);
    latestParams.current = next;
    setSearchParams(next, { replace: true });
  }

  const [searchText, setSearchText] = useDebouncedSearch(q, (value) =>
    updateParams((params) => {
      if (value.trim() === "") {
        params.delete("q");
      } else {
        params.set("q", value);
      }
    }),
  );

  const list = useTraceList(filter);
  const head = useTraceListHead(filter, live);
  const loaded = useMemo(() => list.data?.pages.flatMap((page) => page.traces) ?? [], [list.data]);
  const traces = useMemo(
    () => (head.data === undefined ? loaded : mergeTraces(head.data.traces, loaded)),
    [head.data, loaded],
  );
  useKeepScrollPosition(traces);
  /** Set when the search stopped to answer in time: it can go on from there. */
  const searchedBackTo = list.data?.pages.at(-1)?.searchedBackTo ?? null;
  const hasAccount = useHasAccount();
  const setInside = (value: boolean) =>
    updateParams((params) => {
      if (value) {
        params.set("in", INSIDE);
      } else {
        params.delete("in");
      }
    });

  return (
    <div>
      <LimitNotice />
      <PageHead
        title="Traces"
        action={
          HAS_SERVER && (
            <>
              {hasAccount && (filtered || traces.length > 0) && (
                <Link to={PATHS.start} title="A key, and the lines to add to your agent" className="key">
                  Set up an agent
                </Link>
              )}
              <button
                type="button"
                aria-pressed={live}
                aria-disabled={searchingInside}
                onClick={() => !searchingInside && setLive((value) => !value)}
                title={searchingInside ? "Not while you search every step" : "Check for new traces every 3 seconds while this tab is visible"}
                className="key"
              >
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 rounded-full ${live ? "animate-pulse bg-emerald-500" : "bg-gray-400"}`}
                />
                Live
              </button>
            </>
          )
        }
      />
      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <div className="flex w-full sm:w-auto sm:max-w-[460px] sm:flex-1">
          <select
            aria-label="Search in"
            value={inside ? INSIDE : ""}
            onChange={(event) => setInside(event.target.value === INSIDE)}
            className="h-9 rounded-l-md border border-r-0 border-gray-500 bg-white px-2 text-sm font-semibold focus-visible:z-10 dark:bg-gray-900"
          >
            <option value="">Names</option>
            <option value={INSIDE}>Every step</option>
          </select>
          <label htmlFor={searchId} className="sr-only">
            {inside ? "Search every step" : "Search trace names"}
          </label>
          <input
            id={searchId}
            type="search"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
            placeholder={inside ? "Prompts, answers, errors…" : "Search names…"}
            maxLength={200}
            spellCheck={false}
            className="h-9 min-w-0 flex-1 rounded-r-md border border-gray-500 bg-white px-3 text-sm focus-visible:z-10 dark:bg-gray-900"
          />
        </div>
        <div role="group" aria-label="Filter by status" className="segments">
          {STATUS_OPTIONS.map((option) => (
            <button
              key={option.label}
              type="button"
              aria-pressed={status === option.value}
              title={option.hint}
              onClick={() =>
                updateParams((params) => {
                  if (option.value === null) {
                    params.delete("status");
                  } else {
                    params.set("status", option.value);
                  }
                })
              }
              className="segment"
            >
              {option.label}
            </button>
          ))}
        </div>
        <select
          aria-label="Filter by score"
          title="What you, your team or your code said about the runs"
          value={score ?? ""}
          onChange={({ target: { value } }) =>
            updateParams((params) => {
              if (value === "") {
                params.delete("score");
              } else {
                params.set("score", value);
              }
            })
          }
          className="h-9 rounded-md border border-gray-500 bg-white px-2 text-sm font-semibold dark:bg-gray-900"
        >
          <option value="">Any score</option>
          <option value="good">Good</option>
          <option value="bad">Bad</option>
          <option value="none">No score</option>
        </select>
        {HAS_SERVER && <TimeFilter range={range} onChange={(next) => updateParams((params) => writeTimeRange(params, next))} />}
      </div>

      {live && head.isError && (
        <p role="status" className="mt-2 text-sm text-amber-700 dark:text-amber-400">
          Live updates are failing: {describeError(head.error, "The trace list")} Retrying every few
          seconds.
        </p>
      )}

      <div className="mt-4">
        {list.isPending ? (
          <p role="status" className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
            {searchingInside ? "Reading every step…" : "Loading traces…"}
          </p>
        ) : list.isError && traces.length === 0 ? (
          <ErrorState
            title="Could not load traces"
            error={list.error}
            what="The trace list"
            onRetry={() => void list.refetch()}
          />
        ) : traces.length === 0 ? (
          list.hasNextPage ? (
            <SearchGoesOn list={list} searchedBackTo={searchedBackTo} nothingYet />
          ) : filtered ? (
            <div className="flex flex-col items-center gap-2 py-12 text-center text-sm">
              <p>No traces match these filters.</p>
              {filter.q !== "" && !inside && (
                <button type="button" onClick={() => setInside(true)} className="key">
                  Search every step for it
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setSearchText("");
                  updateParams((params) => {
                    params.delete("status");
                    params.delete("score");
                    params.delete("q");
                    params.delete("in");
                    writeTimeRange(params, ANY_TIME);
                  });
                }}
                className="text-indigo-600 underline dark:text-indigo-400"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <NoRunsYet />
          )
        ) : (
          <>
            {!filtered && <SampleRunsNote traces={traces} />}
            <TraceTable traces={traces} dimmed={list.isPlaceholderData} sought={filter.q} />
            <div className="mt-4 flex flex-col items-center gap-2 text-sm">
              {list.isFetchNextPageError && (
                <ErrorState title="Could not load more traces" error={list.error} what="The trace list" />
              )}
              {searchedBackTo !== null ? (
                <SearchGoesOn list={list} searchedBackTo={searchedBackTo} />
              ) : list.hasNextPage ? (
                <button
                  type="button"
                  onClick={() => void list.fetchNextPage()}
                  disabled={list.isFetchingNextPage}
                  className="key"
                >
                  {list.isFetchingNextPage ? "Loading…" : `Load ${TRACE_PAGE_SIZE} more`}
                </button>
              ) : (
                <>
                  <p className="text-gray-500 dark:text-gray-400">
                    {traces.length === 1 ? "1 trace" : `${traces.length} traces`}, all shown
                  </p>
                  {!filtered && <OfferSampleRuns traces={traces} />}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** When a search inside the runs has not read them all: how far it got, and a way on. */
function SearchGoesOn({
  list,
  searchedBackTo,
  nothingYet = false,
}: {
  list: ReturnType<typeof useTraceList>;
  searchedBackTo: string | null;
  nothingYet?: boolean;
}) {
  return (
    <div className={`flex flex-col items-center gap-2 text-center text-sm ${nothingYet ? "py-12" : ""}`}>
      <p role="status" className="text-gray-600 dark:text-gray-400">
        {nothingYet && "Nothing found so far. "}
        {searchedBackTo !== null && `Read every run back to ${formatTimestamp(searchedBackTo).slice(0, 16)}.`}
      </p>
      <button type="button" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage} className="key">
        {list.isFetchingNextPage ? "Reading…" : "Look further back"}
      </button>
    </div>
  );
}

/** `sought` is marked in the runs that a search inside them found. */
function TraceTable({ traces, dimmed, sought }: { traces: TraceSummary[]; dimmed: boolean; sought: string }) {
  const now = useNow();
  const navigate = useNavigate();
  const cell = "px-2 py-3 whitespace-nowrap md:px-3";
  // The columns come in as the width allows, so the name always keeps its
  // room: below md (phones, also in landscape) only Status, Name, Duration
  // and Errors, with the cost under the name; from md, Tokens and Cost; from
  // lg, Started and Spans. Below md the first and last of them are flush with
  // the page, for the same reason.
  const fromMd = `${cell} hidden md:table-cell`;
  const fromLg = `${cell} hidden lg:table-cell`;

  return (
    <div className={`overflow-x-auto ${dimmed ? "opacity-60" : ""}`}>
      <table className="w-full text-left text-sm">
        <caption className="sr-only">Traces, newest first</caption>
        <thead className="border-b-2 border-ink text-[13px] text-gray-600 dark:border-gray-300 dark:text-gray-400">
          <tr>
            <th scope="col" className={`${cell} max-md:pl-0`}>Status</th>
            <th scope="col" className={`${cell} w-full`}>Name</th>
            <th scope="col" className={fromLg}>Started</th>
            <th scope="col" className={`${cell} text-right`}>Duration</th>
            <th scope="col" className={`${fromLg} text-right`}>Spans</th>
            <th scope="col" className={`${cell} text-right max-md:pr-0`}>Errors</th>
            <th scope="col" className={`${fromMd} text-right`}>Tokens in / out</th>
            <th scope="col" className={`${fromMd} text-right`}>Cost</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-200 dark:divide-gray-800">
          {traces.map((trace) => {
            const href = `/traces/${encodeURIComponent(trace.traceId)}${trace.match === undefined ? "" : `?span=${trace.match.spanId}`}`;
            return (
              <tr
                key={trace.traceId}
                data-row-id={trace.traceId}
                onClick={(event) => {
                  if (!(event.target as HTMLElement).closest("a, button")) {
                    navigate(href);
                  }
                }}
                className="cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-900"
              >
                <td className={`${cell} max-md:pl-0`}>
                  <StatusBadge status={trace.status} />
                </td>
                {/* Below md the name wraps rather than being cut short; from md it is one line, truncated (in full on hover). */}
                <td className="px-2 py-3 wrap-anywhere md:max-w-0 md:truncate md:px-3 md:whitespace-nowrap">
                  {/* Only a long name is cut, not what is beside it. */}
                  <div className="md:flex md:items-center">
                    {trace.replayOf !== null && (
                      <span className="mr-2 flex-none align-middle">
                        <ReplayBadge title={`Replay of trace ${trace.replayOf.traceId}`} />
                      </span>
                    )}
                    <Link to={href} title={trace.name ?? undefined} className="font-semibold hover:underline md:truncate">
                      {trace.name ?? (
                        <span className="italic text-gray-500 dark:text-gray-400">unnamed (root span not received yet)</span>
                      )}
                    </Link>
                    {trace.score != null && (
                      <span className="ml-2 flex-none">
                        <ScoreBadge score={trace.score} />
                      </span>
                    )}
                  </div>
                  <div data-cost-under-name="" className="mt-0.5 text-xs text-gray-600 md:hidden dark:text-gray-400">
                    <Cost usd={trace.costUsd} source={trace.costSource} />
                    <UnpricedCalls trace={trace} compact />
                  </div>
                  {trace.match !== undefined && <MatchLine match={trace.match} sought={sought} />}
                </td>
                <td className={fromLg}>
                  <time dateTime={trace.startTime} title={formatTimestamp(trace.startTime)}>
                    {formatRelativeTime(trace.startTime, now)}
                  </time>
                </td>
                <td className={`${cell} text-right`}>{formatDuration(trace.durationMs)}</td>
                <td className={`${fromLg} text-right`}>{trace.spanCount}</td>
                <td className={`${cell} text-right max-md:pr-0`}>
                  {trace.errorCount > 0 ? (
                    <span
                      title={
                        trace.status === "ok"
                          ? `The run finished, but ${trace.errorCount} span(s) failed along the way`
                          : `${trace.errorCount} span(s) failed`
                      }
                      className="font-semibold text-red-700 dark:text-red-400"
                    >
                      {trace.errorCount}
                    </span>
                  ) : (
                    <span className="text-gray-500 dark:text-gray-400">0</span>
                  )}
                </td>
                <td className={`${fromMd} text-right`}>
                  {formatTokenPair(trace.inputTokens, trace.outputTokens)}
                </td>
                <td className={`${fromMd} text-right`}>
                  <Cost usd={trace.costUsd} source={trace.costSource} />
                  <UnpricedCalls trace={trace} compact />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
