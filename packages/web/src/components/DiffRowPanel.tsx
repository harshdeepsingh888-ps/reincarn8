import { useId, type ReactNode } from "react";
import { Link } from "react-router";

import { useSpanDetail } from "../api/queries";
import type { DiffRow, SpanBrief, SpanDetail } from "../api/types";
import { rowName } from "../lib/diff-tree";
import { formatDelta, formatDuration, formatTokens } from "../lib/format";
import { prettyJson } from "../lib/line-diff";
import { Cost, CostDelta } from "./Cost";
import { DiffStateBadge } from "./DiffBadges";
import { describeError } from "./ErrorState";
import { KindIcon } from "./KindIcon";
import { SideBySideDiff } from "./SideBySideDiff";
import { TotalMark } from "./TotalMark";
import { WrapText } from "./WrapText";

interface DiffRowPanelProps {
  row: DiffRow;
  baseTraceId: string;
  headTraceId: string;
}

const MODE_LABELS: Record<string, string> = {
  cached: "served from the recording",
  live: "ran live",
  blocked: "blocked",
};

/** One side's token count, marked Σ when it is a total over the spans below it. */
function Tokens({ side, field }: { side: SpanBrief | null | undefined; field: "inputTokens" | "outputTokens" }) {
  const value = side?.[field];
  return (
    <>
      {side?.tokensIncludeChildren === true && value !== null && value !== undefined && <TotalMark what="tokens" />}
      {formatTokens(value)}
    </>
  );
}

function SideCost({ side }: { side: SpanBrief | null | undefined }) {
  return (
    <>
      {side?.costIncludesChildren === true && side.costUsd !== null && <TotalMark what="cost" />}
      <Cost usd={side?.costUsd} source={side?.costSource} />
    </>
  );
}

function errorText(span: SpanBrief | null): string {
  if (span === null || span.error === null) {
    return "—";
  }
  return [span.error.type, span.error.message].filter((part) => part !== null).join(": ") || "Error";
}

/** Text wraps between words; an identifier such as an error type splits only when it cannot fit. */
function wrapped(value: ReactNode): ReactNode {
  return typeof value === "string" ? <WrapText text={value} /> : value;
}

/** Whether a delta is a change worth a line: not unknown, not zero. */
function isChange(delta: number | null | undefined): boolean {
  return delta !== null && delta !== undefined && Number.isFinite(delta) && delta !== 0;
}

function Fact({
  label,
  base,
  head,
  delta,
  changed = false,
}: {
  label: string;
  base: ReactNode;
  head: ReactNode;
  delta?: ReactNode;
  /** Whether `delta` is a real change, so it also shows under Head in a narrow panel (not "—" or "no change"). */
  changed?: boolean;
}) {
  return (
    <tr className="align-top">
      <th scope="row" className="py-1 pr-2 text-left font-normal text-gray-500 @lg:pr-3 dark:text-gray-400">
        {label}
      </th>
      <td className="min-w-0 break-words py-1 pr-2 @lg:pr-3">{wrapped(base)}</td>
      <td className="min-w-0 break-words py-1 pr-2 @lg:pr-3">
        {wrapped(head)}
        {/* In a narrow panel the Change column gives its room to Base and Head: the change shows under Head. */}
        {changed && delta !== undefined && (
          <div data-change-under-head="" className="tabular-nums text-xs text-gray-600 @lg:hidden dark:text-gray-400">
            {delta}
          </div>
        )}
      </td>
      <td className="hidden py-1 text-right tabular-nums text-gray-600 @lg:table-cell dark:text-gray-400">{delta ?? ""}</td>
    </tr>
  );
}

function SpanLink({ traceId, span }: { traceId: string; span: SpanBrief | null }) {
  if (span === null) {
    return <span className="italic text-gray-500">none</span>;
  }
  return (
    // One line: cut short when narrow, in full on hover.
    <Link
      to={`/traces/${traceId}?span=${span.spanId}`}
      title={span.spanId}
      className="block truncate font-mono text-xs text-indigo-600 underline dark:text-indigo-400"
    >
      {span.spanId}
    </Link>
  );
}

/**
 * The selected pair: how the two spans compare, field by field, and their
 * input and output side by side. Payloads are fetched for these two spans
 * only, when the row is selected.
 */
export function DiffRowPanel({ row, baseTraceId, headTraceId }: DiffRowPanelProps) {
  const base = useSpanDetail(baseTraceId, row.base?.spanId ?? null);
  const head = useSpanDetail(headTraceId, row.head?.spanId ?? null);
  const span = row.head ?? row.base;
  const both = row.base !== null && row.head !== null;

  return (
    // Its columns follow the panel's width, not the window's: beside the tree the panel is narrower than on a tablet.
    <div className="@container px-4 pb-6">
      <div className="sticky top-0 z-10 -mx-4 bg-white px-4 pb-2 pt-3 dark:bg-gray-950">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          {span !== null && <KindIcon kind={span.kind} />}
          <span className="min-w-0 break-words">
            <WrapText text={rowName(row)} />
          </span>
          <span className="ml-auto">
            <DiffStateBadge state={row.state} />
          </span>
        </h2>
        {row.changes.length > 0 && (
          <p className="mt-1 text-sm text-amber-800 dark:text-amber-300">Differs in: {row.changes.join(", ")}</p>
        )}
      </div>

      {/* A different input is why a replay stopped a call: show it first. */}
      {row.changes.includes("input") && <PayloadDiff field="input" row={row} base={base} head={head} first />}
      <table className="w-full table-fixed text-sm">
        <colgroup>
          <col className="w-20 @lg:w-24" />
          <col />
          <col />
          <col className="w-0 @lg:w-24" />
        </colgroup>
        <thead className="text-left text-xs text-gray-500 dark:text-gray-400">
          <tr>
            <td />
            <th scope="col" className="pb-1 font-medium">
              Base
            </th>
            <th scope="col" className="pb-1 font-medium">
              Head
            </th>
            <th scope="col" className="hidden pb-1 text-right font-medium @lg:table-cell">
              Change
            </th>
          </tr>
        </thead>
        <tbody>
          <Fact
            label="Span"
            base={<SpanLink traceId={baseTraceId} span={row.base} />}
            head={<SpanLink traceId={headTraceId} span={row.head} />}
          />
          {row.base !== null && row.head !== null && row.base.name !== row.head.name && (
            <Fact label="Name" base={row.base.name} head={row.head.name} />
          )}
          <Fact label="Status" base={row.base?.status ?? "—"} head={row.head?.status ?? "—"} />
          <Fact label="Error" base={errorText(row.base)} head={errorText(row.head)} />
          <Fact label="Model" base={row.base?.model ?? "—"} head={row.head?.model ?? "—"} />
          <Fact
            label="Duration"
            base={formatDuration(row.base?.durationMs)}
            head={formatDuration(row.head?.durationMs)}
            delta={both ? formatDelta(row.deltas.durationMs, formatDuration) : undefined}
            changed={both && isChange(row.deltas.durationMs)}
          />
          <Fact
            label="Tokens in"
            base={<Tokens side={row.base} field="inputTokens" />}
            head={<Tokens side={row.head} field="inputTokens" />}
            delta={both ? formatDelta(row.deltas.inputTokens, formatTokens) : undefined}
            changed={both && isChange(row.deltas.inputTokens)}
          />
          <Fact
            label="Tokens out"
            base={<Tokens side={row.base} field="outputTokens" />}
            head={<Tokens side={row.head} field="outputTokens" />}
            delta={both ? formatDelta(row.deltas.outputTokens, formatTokens) : undefined}
            changed={both && isChange(row.deltas.outputTokens)}
          />
          <Fact
            label="Cost"
            base={<SideCost side={row.base} />}
            head={<SideCost side={row.head} />}
            delta={both ? <CostDelta delta={row.deltas.costUsd} source={row.deltas.costSource} /> : undefined}
            changed={both && isChange(row.deltas.costUsd)}
          />
          {row.head?.replayMode != null && (
            <Fact
              label="Replay"
              base=""
              head={MODE_LABELS[row.head.replayMode] ?? row.head.replayMode}
            />
          )}
        </tbody>
      </table>

      {!row.changes.includes("input") && <PayloadDiff field="input" row={row} base={base} head={head} />}
      <PayloadDiff field="output" row={row} base={base} head={head} />
    </div>
  );
}

type DetailQuery = ReturnType<typeof useSpanDetail>;

/** A side's payload as text: pretty JSON with sorted keys, or null when there is none. */
function payloadText(detail: SpanDetail | undefined, field: "input" | "output"): string | null {
  if (detail === undefined || !Object.prototype.hasOwnProperty.call(detail, field)) {
    return null;
  }
  return prettyJson(detail[field] ?? null);
}

function PayloadDiff({
  field,
  row,
  base,
  head,
  first = false,
}: {
  field: "input" | "output";
  row: DiffRow;
  base: DetailQuery;
  head: DetailQuery;
  /** Above the facts table, not below it. */
  first?: boolean;
}) {
  const id = useId();
  const title = field === "input" ? "Input" : "Output";
  const sides = [
    { name: "base", brief: row.base, query: base },
    { name: "head", brief: row.head, query: head },
  ] as const;
  const loading = sides.some((side) => side.brief !== null && side.query.isPending);
  const failed = sides.find((side) => side.brief !== null && side.query.isError);

  let body: ReactNode;
  if (failed !== undefined) {
    body = (
      <div role="alert" className="text-sm text-red-700 dark:text-red-400">
        <p>
          Could not load the {failed.name} span. {describeError(failed.query.error, "This span")}
        </p>
        <button type="button" onClick={() => void failed.query.refetch()} className="mt-1 underline">
          Retry
        </button>
      </div>
    );
  } else if (loading) {
    body = (
      <p role="status" className="text-sm text-gray-500">
        Loading {field}…
      </p>
    );
  } else {
    const baseText = row.base === null ? null : payloadText(base.data, field);
    const headText = row.head === null ? null : payloadText(head.data, field);
    const notes: string[] = [];
    if (row.base !== null && baseText === null) notes.push("Not recorded in base.");
    if (row.head !== null && headText === null) notes.push("Not recorded in head.");
    body =
      baseText === null && headText === null ? (
        <p className="text-sm italic text-gray-500">
          {row.base !== null && row.head !== null ? "Not recorded in either run." : "Not recorded."}
        </p>
      ) : (
        <>
          {notes.length > 0 && <p className="mb-2 text-xs text-gray-600 dark:text-gray-400">{notes.join(" ")}</p>}
          {baseText !== null && headText !== null && baseText === headText && (
            <p className="mb-2 text-xs text-gray-600 dark:text-gray-400">Identical in both runs.</p>
          )}
          <SideBySideDiff label={title} base={baseText} head={headText} />
        </>
      );
  }

  return (
    <section
      aria-labelledby={id}
      className={first ? "mb-3 border-b border-gray-200 pb-3 dark:border-gray-800" : "mt-3 border-t border-gray-200 pt-3 dark:border-gray-800"}
    >
      <h3 id={id} className="mb-2 text-sm font-semibold">
        {title}
      </h3>
      {body}
    </section>
  );
}
