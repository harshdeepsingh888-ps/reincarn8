import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";

import { isApiError } from "../api/client";
import { useDiff } from "../api/queries";
import type { DiffNumbers, DiffState, TraceDiff, TraceSummary } from "../api/types";
import { Cost, CostDelta, UnpricedCalls } from "../components/Cost";
import { BackToTree } from "../components/BackToTree";
import { DiffStateBadge } from "../components/DiffBadges";
import { DiffRowPanel } from "../components/DiffRowPanel";
import { DiffTree, type DiffScrollTarget } from "../components/DiffTree";
import { DivergenceSummary } from "../components/DivergenceSummary";
import { jumpTarget, noDivergenceMessage } from "../lib/divergence";
import { ErrorState } from "../components/ErrorState";
import { MakeTestButtonFor } from "../components/MakeTestPanel";
import { StatusBadge } from "../components/StatusBadge";
import { useOtherProject } from "../connection/run-project";
import { unpricedCaution } from "../lib/costNotes";
import { bringIntoView, useDetailsInView } from "../lib/details-in-view";
import { ancestorKeys, indexDiffRows, isNotRunKey, notRunGroupOf, visibleDiffRows } from "../lib/diff-tree";
import { formatDelta, formatDuration, formatTimestamp, formatTokens } from "../lib/format";
import { LIST_PATH } from "../lib/list-path";
import { diffPageName, usePageTitle } from "../lib/page-title";
import { useHideWording } from "../lib/use-hide-wording";

const TRACE_ID = /^[0-9a-f]{32}$/;
const STATE_ORDER: DiffState[] = ["changed", "added", "removed", "not_run", "cached", "skipped", "same"];
const linkClass = "text-indigo-600 underline dark:text-indigo-400";

/** /diff?base=&head=: two traces compared span by span. */
export function DiffPage() {
  const [searchParams] = useSearchParams();
  const base = searchParams.get("base") ?? "";
  const head = searchParams.get("head") ?? "";
  const named = TRACE_ID.test(base) && TRACE_ID.test(head);
  // With two traces DiffLoader names the page, and its effects run before these.
  usePageTitle(named ? null : "Compare traces");

  if (!named) {
    return (
      <div className="mx-auto max-w-xl space-y-4 py-8">
        <h1 className="text-[24px]">Compare two traces</h1>
        <p role="alert" className="text-sm text-gray-700 dark:text-gray-300">
          This page needs two trace IDs, as <code>/diff?base=…&amp;head=…</code>: each 32 lowercase hex characters.
          Open it from a replay&apos;s &quot;Compare with source&quot; link, or from the replays listed on a trace.
        </p>
        <Link to={LIST_PATH} className="key">
          Back to all traces
        </Link>
      </div>
    );
  }
  return <DiffLoader key={`${base}:${head}`} base={base} head={head} />;
}

function DiffLoader({ base, head }: { base: string; head: string }) {
  const diff = useDiff(base, head);
  const looking = useOtherProject(base, isApiError(diff.error, "not_found"));
  usePageTitle(
    diff.data !== undefined
      ? diffPageName(diff.data.base, diff.data.head)
      : !diff.isError || looking
        ? null
        : isApiError(diff.error, "not_found")
          ? "Trace not found"
          : "Could not compare these traces",
  );
  if (diff.isPending || looking) {
    return (
      <p role="status" className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
        Comparing traces…
      </p>
    );
  }
  if (diff.isError) {
    const notFound = isApiError(diff.error, "not_found");
    return (
      <div className="mx-auto max-w-xl space-y-4 py-8">
        <ErrorState
          title={notFound ? "Trace not found" : "Could not compare these traces"}
          error={diff.error}
          what="One of these traces"
          onRetry={notFound ? undefined : () => void diff.refetch()}
        />
        <Link to={LIST_PATH} className="key">
          Back to all traces
        </Link>
      </div>
    );
  }
  return <DiffView diff={diff.data} />;
}

function TraceCard({ label, trace, makeTest = false }: { label: string; trace: TraceSummary; makeTest?: boolean }) {
  return (
    <div className="min-w-0 rounded-lg border border-gray-200 px-3 py-2 dark:border-gray-800">
      <p className="text-[13px] text-gray-500 dark:text-gray-400">{label}</p>
      <p className="flex min-w-0 items-center gap-2">
        <Link to={`/traces/${trace.traceId}`} className={`truncate font-medium ${linkClass}`}>
          {trace.name ?? "(unnamed trace)"}
        </Link>
        <StatusBadge status={trace.status} />
      </p>
      <p className="text-xs text-gray-500 dark:text-gray-400">
        <time dateTime={trace.startTime}>{formatTimestamp(trace.startTime)}</time> ·{" "}
        <code>{trace.traceId}</code>
      </p>
      {makeTest && (
        <div className="mt-2">
          <MakeTestButtonFor traceId={trace.traceId} />
        </div>
      )}
    </div>
  );
}

type Amount = "durationMs" | "inputTokens" | "outputTokens";

const TOTALS: Array<{ label: string; key: Amount; format: (value: number) => string }> = [
  { label: "Duration", key: "durationMs", format: formatDuration },
  { label: "Tokens in", key: "inputTokens", format: formatTokens },
  { label: "Tokens out", key: "outputTokens", format: formatTokens },
];

function amount(numbers: DiffNumbers, key: Amount, format: (value: number) => string): string {
  const value = numbers[key];
  return value === null ? "—" : format(value);
}

function Totals({ diff }: { diff: TraceDiff }) {
  const { totals } = diff.summary;
  // Below sm each row's label sits on a line of its own above its values,
  // so the three values have the width of a phone (360 px) to themselves.
  // A value never wraps inside itself (≈−$0.00002 stays whole).
  const pad = "px-1.5 text-right sm:px-3";
  const whole = `${pad} whitespace-nowrap`;
  // Every row keeps four cells, so the columns line up at every width. From
  // sm the first is the row's label; below sm it is an empty column (its
  // text visually hidden, still the row's header for screen readers) and the
  // label shows on the line above instead.
  const rowHeader = "whitespace-nowrap p-0 text-left font-normal text-gray-500 sm:pr-3 dark:text-gray-400";
  const header = (label: string) => (
    <th scope="row" className={rowHeader}>
      <span className="sr-only sm:not-sr-only">{label}</span>
    </th>
  );
  const stacked = (label: string) => (
    <tr key={`${label}-label`} aria-hidden="true" className="sm:hidden">
      <td colSpan={4} className="pt-1 text-xs text-gray-500 dark:text-gray-400">
        {label}
      </td>
    </tr>
  );
  return (
    <table aria-label="Totals" className="text-sm">
      <thead className="text-xs text-gray-500 dark:text-gray-400">
        <tr>
          <td className="p-0" />
          <th scope="col" className={`${pad} font-medium`}>
            Base
          </th>
          <th scope="col" className={`${pad} font-medium`}>
            Head
          </th>
          <th scope="col" className={`${pad} font-medium`}>
            Change
          </th>
        </tr>
      </thead>
      <tbody>
        {TOTALS.map(({ label, key, format }) => [
          stacked(label),
          <tr key={key}>
            {header(label)}
            <td className={whole}>{amount(totals.base, key, format)}</td>
            <td className={whole}>{amount(totals.head, key, format)}</td>
            <td className={whole}>{formatDelta(totals.delta[key], format)}</td>
          </tr>,
        ])}
        {stacked("Cost")}
        <tr>
          {header("Cost")}
          <td className={pad}>
            {/* The amount stays whole; the unpriced count may go to the next line. */}
            <span className="whitespace-nowrap">
              <Cost usd={totals.base.costUsd} source={totals.base.costSource} />
            </span>
            <UnpricedCalls trace={diff.base} compact />
          </td>
          <td className={pad}>
            <span className="whitespace-nowrap">
              <Cost usd={totals.head.costUsd} source={totals.head.costSource} />
            </span>
            <UnpricedCalls trace={diff.head} compact />
          </td>
          <td className={whole}>
            <CostDelta delta={totals.delta.costUsd} source={totals.delta.costSource} />
          </td>
        </tr>
      </tbody>
    </table>
  );
}

function Saved({ diff }: { diff: TraceDiff }) {
  const { saved, counts } = diff.summary;
  if (saved === null) {
    return null;
  }
  const served = counts.cached;
  // What the recording spent on those steps; unknown amounts (no price for
  // the model, say) are left out rather than shown as zero.
  const tokens =
    saved.inputTokens === null && saved.outputTokens === null
      ? null
      : (saved.inputTokens ?? 0) + (saved.outputTokens ?? 0);
  const parts: Array<{ key: string; node: ReactNode }> = [];
  if (tokens !== null) {
    parts.push({ key: "tokens", node: `${formatTokens(tokens)} tokens` });
  }
  if (saved.costUsd !== null) {
    parts.push({ key: "cost", node: <Cost usd={saved.costUsd} source={saved.costSource} /> });
  }
  if (saved.durationMs !== null) {
    parts.push({ key: "duration", node: formatDuration(saved.durationMs) });
  }
  const caution = unpricedCaution(diff.base, diff.head);
  return (
    <p className="text-sm text-sky-900 dark:text-sky-200" data-testid="diff-saved">
      Served {served.toLocaleString("en-US")} {served === 1 ? "step" : "steps"} from the recording
      {parts.length > 0 && ", saving "}
      {parts.map((part, index) => (
        <Fragment key={part.key}>
          {index === 0 ? "" : index === parts.length - 1 ? " and " : ", "}
          {part.node}
        </Fragment>
      ))}
      .
      {caution !== null && (
        <span className="text-gray-600 dark:text-gray-400" data-testid="diff-unpriced">{` ${caution}`}</span>
      )}
    </p>
  );
}

function Relation({ diff, children }: { diff: TraceDiff; children?: ReactNode }) {
  if (diff.relation === "replay") {
    const fromSpan = diff.head.replayOf?.spanId ?? null;
    if (fromSpan === null) {
      const notRun = diff.summary.counts.not_run ?? 0;
      return (
        <p className="text-sm text-gray-700 dark:text-gray-300">
          {notRun > 0
            ? `Head is a full replay of base that stopped early: ${notRun.toLocaleString("en-US")} recorded ${
                notRun === 1 ? "span was" : "spans were"
              } not run. Spans are matched to the recorded spans they replayed.`
            : "Head is a full replay of base, every recorded call served: spans are matched to the recorded spans they replayed."}{" "}
          {children}
        </p>
      );
    }
    const point = diff.rows.find((row) => row.base?.spanId === fromSpan)?.base?.name;
    return (
      <p className="text-sm text-gray-700 dark:text-gray-300">
        Head is a replay of base{point === undefined ? "" : <> from <strong>{point}</strong></>}: spans are matched
        to the recorded spans they replayed. {children}
      </p>
    );
  }
  return (
    <p className="text-sm text-gray-700 dark:text-gray-300">
      Unrelated traces: spans are matched by their place in the tree (kind, name and order among siblings). {children}
    </p>
  );
}

function DiffView({ diff }: { diff: TraceDiff }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedKey = searchParams.get("row");
  const { counts } = diff.summary;
  const [hideWording, setHideWording] = useHideWording();
  const firstDivergence = jumpTarget(diff, hideWording);
  const stoppedOnly = firstDivergence !== null && diff.rows.find((row) => row.key === firstDivergence)?.state === "not_run";
  const index = useMemo(() => indexDiffRows(diff.rows), [diff.rows]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const groupOf = (key: string | null): string | null => {
    const at = key === null ? undefined : index.indexByKey.get(key);
    return at === undefined ? null : notRunGroupOf(diff.rows, at);
  };
  // Spans not run are one row until opened; a row asked for in the URL opens its group.
  const [openNotRun, setOpenNotRun] = useState<ReadonlySet<string>>(() => {
    const group = groupOf(selectedKey);
    return new Set(group === null ? [] : [group]);
  });
  const [activeKey, setActiveKey] = useState<string | null>(selectedKey);
  const [scrollTarget, setScrollTarget] = useState<DiffScrollTarget | null>(() =>
    selectedKey === null ? null : { key: selectedKey, request: 0 },
  );
  const visible = useMemo(() => visibleDiffRows(index, collapsed, openNotRun), [index, collapsed, openNotRun]);
  const selectedIndex = selectedKey === null ? undefined : index.indexByKey.get(selectedKey);
  const selected = selectedIndex === undefined ? null : (diff.rows[selectedIndex] ?? null);
  const treeRef = useRef<HTMLElement>(null);
  const { panelRef, showDetails } = useDetailsInView(selectedKey);

  useEffect(() => {
    if (panelRef.current !== null) {
      panelRef.current.scrollTop = 0;
    }
  }, [selectedKey]);

  function select(key: string) {
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params);
        next.set("row", key);
        return next;
      },
      { replace: true },
    );
  }

  // With no row in the URL, select the one "Jump to first divergence" goes
  // to, once: replacing the history entry, as every selection does.
  const selectedOnLoad = useRef(false);
  useEffect(() => {
    if (selectedOnLoad.current) {
      return;
    }
    selectedOnLoad.current = true;
    if (selectedKey === null && firstDivergence !== null) {
      reveal(firstDivergence, false);
    }
  }, []);

  /** Selects a row anywhere: opens its ancestors (and its spans not run), scrolls to it and focuses the tree on it. */
  function reveal(key: string, focus = true) {
    const group = groupOf(key);
    if (group !== null && !openNotRun.has(group)) {
      setOpenNotRun((current) => new Set([...current, group]));
    }
    const ancestors = ancestorKeys(index, key);
    if (ancestors.some((ancestor) => collapsed.has(ancestor))) {
      setCollapsed((current) => {
        const next = new Set(current);
        for (const ancestor of ancestors) {
          next.delete(ancestor);
        }
        return next;
      });
    }
    select(key);
    setActiveKey(key);
    setScrollTarget((current) => ({ key, request: (current?.request ?? 0) + 1, focus }));
  }

  /** Selects a row and brings it on screen, though it may be selected already: the first divergence is, on arrival. */
  function goTo(key: string) {
    reveal(key);
    bringIntoView(treeRef.current, "nearest");
  }

  function toggle(key: string, expanded: boolean) {
    if (isNotRunKey(key)) {
      setOpenNotRun((current) => {
        const next = new Set(current);
        if (expanded) {
          next.add(key);
        } else {
          next.delete(key);
        }
        return next;
      });
      return;
    }
    setCollapsed((current) => {
      const next = new Set(current);
      if (expanded) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
    if (!expanded && activeKey !== null && ancestorKeys(index, activeKey).includes(key)) {
      setActiveKey(key);
    }
  }

  return (
    <div className="flex flex-col gap-3 lg:h-[calc(100dvh-var(--header)-2rem)]">
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Link to={LIST_PATH} className="key">
            ← Traces
          </Link>
          <h1 className="text-[24px]">Compare traces</h1>
          <div className="ml-auto">
            {firstDivergence !== null ? (
              <button
                type="button"
                onClick={() => goTo(firstDivergence)}
                className="key go"
              >
                {stoppedOnly ? "Jump to where the run stopped" : "Jump to first divergence"}
              </button>
            ) : (
              <p className="text-sm text-gray-600 dark:text-gray-400">{noDivergenceMessage(diff.summary, hideWording)}</p>
            )}
          </div>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <TraceCard label="Base" trace={diff.base} />
          <TraceCard label="Head" trace={diff.head} makeTest />
        </div>
        <Relation diff={diff} />
        <div className="flex flex-wrap items-start gap-x-8 gap-y-3">
          <ul aria-label="Span counts" className="flex flex-wrap gap-1.5">
            {STATE_ORDER.filter((state) => (counts[state] ?? 0) > 0 || state === "same").map((state) => (
              <li key={state}>
                <DiffStateBadge state={state} count={counts[state] ?? 0} />
              </li>
            ))}
          </ul>
          <Totals diff={diff} />
          <DivergenceSummary diff={diff} hideWording={hideWording} onHideWordingChange={setHideWording} />
        </div>
        <Saved diff={diff} />
      </header>

      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(560px,1fr)_minmax(0,1fr)]">
        <section
          ref={treeRef}
          aria-label="Aligned span tree"
          className="h-[60vh] min-h-0 scroll-mt-[calc(var(--header)+1rem)] overflow-hidden rounded-lg border border-gray-200 lg:h-auto dark:border-gray-800"
        >
          {visible.length === 0 ? (
            <p className="p-4 text-sm text-gray-500 dark:text-gray-400">Neither trace has spans yet.</p>
          ) : (
            <DiffTree
              rows={visible}
              selectedKey={selected?.key ?? null}
              activeKey={activeKey}
              firstDivergence={firstDivergence}
              hideWording={hideWording}
              scrollTarget={scrollTarget}
              onActiveChange={setActiveKey}
              onSelect={(key) => {
                select(key);
                showDetails(key);
              }}
              onToggle={toggle}
            />
          )}
        </section>

        <section
          ref={panelRef}
          aria-label="Selected span pair"
          className={`@container relative min-h-0 scroll-mt-[calc(var(--header)+1rem)] overflow-auto rounded-lg border border-gray-200 dark:border-gray-800 ${
            selected === null ? "" : "max-lg:min-h-[calc(100dvh-var(--header)-2rem)]"
          }`}
        >
          {selected !== null && <BackToTree onClick={() => goTo(selected.key)} />}
          {selected !== null ? (
            <DiffRowPanel
              key={selected.key}
              row={selected}
              baseTraceId={diff.base.traceId}
              headTraceId={diff.head.traceId}
            />
          ) : (
            <div className="p-4 text-sm text-gray-600 dark:text-gray-400">
              {selectedKey !== null ? (
                <p role="alert">
                  This comparison has no row <code>{selectedKey}</code>. Pick one from the tree.
                </p>
              ) : (
                <p>
                  Select a span to compare its status, error, usage, input and output across both runs. Use the arrow
                  keys in the tree, and Enter to select.
                </p>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
