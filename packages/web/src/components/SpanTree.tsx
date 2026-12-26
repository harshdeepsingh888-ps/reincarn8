import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from "react";

import { unpricedReason } from "../lib/costNotes";
import { formatDuration } from "../lib/format";
import { indentPx } from "../lib/indent";
import { isServed } from "../lib/replay";
import type { SpanRow, TreeRow } from "../lib/tree";
import { axisTicks, barLayout, isOutsideParent, labelsToShow, type TimeWindow } from "../lib/waterfall";
import { DepthMarker } from "./DepthMarker";
import { KindIcon, kindStyle } from "./KindIcon";
import { RecoveredBadge } from "./RecoveredBadge";
import { ServedBadge } from "./ServedBadge";

export const ROW_HEIGHT = 28;

export function spanRowDomId(spanId: string): string {
  return `span-row-${spanId}`;
}

export interface ScrollTarget {
  spanId: string;
  /** Changes on every request, so the same span can be scrolled to twice. */
  request: number;
  /**
   * Also moves keyboard focus to the tree, with the span as its active
   * row, so the arrow keys work from there at once.
   */
  focus?: boolean;
}

interface SpanTreeProps {
  rows: TreeRow[];
  timeline: TimeWindow;
  selectedId: string | null;
  activeId: string | null;
  scrollTarget: ScrollTarget | null;
  onActiveChange(spanId: string): void;
  onSelect(spanId: string): void;
  onToggle(spanId: string, expanded: boolean): void;
  /** Failed spans the run recovered from: shown as recovered, not as failures. */
  recoveredIds?: ReadonlySet<string>;
  /** The calls the trace's cost leaves out (unpricedCallIds): marked "no $". */
  unpricedIds?: ReadonlySet<string>;
}

/**
 * The span tree and its waterfall, one row per visible span. Rows are
 * virtualized, so only those on screen are in the DOM: a 2,000-span trace
 * renders a few dozen rows. Keyboard focus stays on the tree and moves
 * through aria-activedescendant, which survives rows being unmounted.
 */
export function SpanTree({
  rows,
  timeline,
  selectedId,
  activeId,
  scrollTarget,
  onActiveChange,
  onSelect,
  onToggle,
  recoveredIds,
  unpricedIds,
}: SpanTreeProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  const indexById = useMemo(() => {
    const map = new Map<string, number>();
    rows.forEach((row, index) => {
      if (row.type === "span") {
        map.set(row.span.spanId, index);
      }
    });
    return map;
  }, [rows]);

  useEffect(() => {
    if (scrollTarget === null) {
      return;
    }
    const index = indexById.get(scrollTarget.spanId);
    if (index !== undefined) {
      virtualizer.scrollToIndex(index, { align: "auto" });
    }
    if (scrollTarget.focus === true) {
      // preventScroll: the virtualizer has just scrolled the row into view.
      scrollRef.current?.focus({ preventScroll: true });
    }
    // Only a new request scrolls; row changes alone must not.
  }, [scrollTarget]);

  const activeIndex = activeId === null ? -1 : (indexById.get(activeId) ?? -1);

  function spanRowAt(index: number): SpanRow | null {
    const row = rows[index];
    return row?.type === "span" ? row : null;
  }

  function moveTo(index: number) {
    const row = spanRowAt(index);
    if (row !== null) {
      onActiveChange(row.span.spanId);
      virtualizer.scrollToIndex(index, { align: "auto" });
    }
  }

  /** The next span row from `from` in `direction`, skipping headers. */
  function step(from: number, direction: 1 | -1): number {
    for (let index = from + direction; index >= 0 && index < rows.length; index += direction) {
      if (rows[index]?.type === "span") {
        return index;
      }
    }
    return from;
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const current = activeIndex === -1 ? step(-1, 1) : activeIndex;
    const row = spanRowAt(current);
    let handled = true;

    switch (event.key) {
      case "ArrowDown":
        moveTo(activeIndex === -1 ? current : step(current, 1));
        break;
      case "ArrowUp":
        moveTo(activeIndex === -1 ? current : step(current, -1));
        break;
      case "Home":
        moveTo(step(-1, 1));
        break;
      case "End":
        moveTo(step(rows.length, -1));
        break;
      case "ArrowRight":
        if (row?.hasChildren && !row.expanded) {
          onToggle(row.span.spanId, true);
        } else if (row?.expanded) {
          moveTo(step(current, 1));
        }
        break;
      case "ArrowLeft":
        if (row?.expanded) {
          onToggle(row.span.spanId, false);
        } else if (row?.parent) {
          const parentIndex = indexById.get(row.parent.spanId);
          if (parentIndex !== undefined) {
            moveTo(parentIndex);
          }
        }
        break;
      case "Enter":
      case " ":
        if (row !== null) {
          onSelect(row.span.spanId);
        }
        break;
      default:
        handled = false;
    }
    if (handled) {
      event.preventDefault();
    }
  }

  const ticks = axisTicks(timeline.durationMs);
  const axisKey = ticks.join(",");
  const axisRef = useRef<HTMLDivElement>(null);
  // A narrow axis cannot fit every label: hide the ones that would touch a
  // neighbour, measured where they are drawn, again whenever the axis resizes.
  useLayoutEffect(() => {
    const axis = axisRef.current;
    if (axis === null) {
      return undefined;
    }
    const update = () => {
      const labels = Array.from(axis.querySelectorAll<HTMLElement>("[data-axis-label]"));
      const boxes = labels.map((label) => label.getBoundingClientRect());
      // No layout (jsdom): nothing to measure, so every label stays.
      const shown = boxes.every((box) => box.width === 0) ? labels.map(() => true) : labelsToShow(boxes);
      labels.forEach((label, index) => {
        label.style.visibility = shown[index] === true ? "" : "hidden";
      });
    };
    update();
    if (typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(update);
    observer.observe(axis);
    return () => observer.disconnect();
  }, [axisKey]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex border-b border-gray-200 text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
        <div className="w-[max(45%,min(340px,70%))] shrink-0 px-2 py-1">Span</div>
        {/* The timeline is the tape. Its axis and its bars have the same 8px at each end, so neither touches the edge. */}
        <div className="min-w-0 flex-1 bg-tape px-2 py-1 text-gray-300" aria-hidden="true">
          <div ref={axisRef} className="relative">
            {ticks.map((tick, index) => (
              <span
                key={index}
                data-axis-label=""
                className="absolute -translate-x-1/2 whitespace-nowrap first:translate-x-0 last:-translate-x-full"
                style={{ left: `${ticks.length === 1 ? 0 : (index / (ticks.length - 1)) * 100}%` }}
              >
                {formatDuration(tick)}
              </span>
            ))}
            &nbsp;
          </div>
        </div>
      </div>

      <div
        ref={scrollRef}
        role="tree"
        aria-label="Spans"
        tabIndex={0}
        aria-activedescendant={activeId !== null && activeIndex !== -1 ? spanRowDomId(activeId) : undefined}
        onKeyDown={onKeyDown}
        className="relative min-h-0 flex-1 overflow-auto"
      >
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {/* The tape in one piece under the rows' own: at a zoom such as 110% there would be light seams between them. */}
          <div aria-hidden="true" className="absolute inset-y-0 right-0 left-[max(45%,min(340px,70%))] bg-tape" />
          {virtualizer.getVirtualItems().map((item) => {
            const row = rows[item.index];
            if (row === undefined) {
              return null;
            }
            const style = { height: item.size, transform: `translateY(${item.start}px)` };
            if (row.type === "orphans-header") {
              return (
                <div
                  key="orphans-header"
                  role="none"
                  style={style}
                  className="absolute left-0 right-0 top-0 flex items-center border-y border-amber-200 bg-amber-50 px-2 text-xs font-semibold text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200"
                >
                  Orphans: {row.count} {row.count === 1 ? "span" : "spans"} whose parent has not arrived
                </div>
              );
            }
            return (
              <SpanTreeRow
                key={row.span.spanId}
                row={row}
                timeline={timeline}
                style={style}
                selected={row.span.spanId === selectedId}
                active={row.span.spanId === activeId}
                recovered={recoveredIds?.has(row.span.spanId) ?? false}
                unpriced={unpricedIds?.has(row.span.spanId) ?? false}
                onClick={() => {
                  onActiveChange(row.span.spanId);
                  onSelect(row.span.spanId);
                }}
                onToggle={() => onToggle(row.span.spanId, !row.expanded)}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

interface SpanTreeRowProps {
  row: SpanRow;
  timeline: TimeWindow;
  style: { height: number; transform: string };
  selected: boolean;
  active: boolean;
  /** A failed span the run recovered from. */
  recovered: boolean;
  /** A call the trace's cost leaves out. */
  unpriced: boolean;
  onClick(): void;
  onToggle(): void;
}

function SpanTreeRow({
  row,
  timeline,
  style,
  selected,
  active,
  recovered: recoveredFrom,
  unpriced: isUnpriced,
  onClick,
  onToggle,
}: SpanTreeRowProps) {
  const { span, depth } = row;
  const recovered = span.status === "error" && recoveredFrom;
  const failed = span.status === "error" && !recovered;
  const bar = barLayout(span, timeline);
  const outside = isOutsideParent(span, row.parent);
  const unpriced = isUnpriced ? unpricedReason(span) : null;
  const served = isServed(span);

  const background = selected
    ? "bg-indigo-100 dark:bg-indigo-950"
    : failed
      ? "bg-red-50 hover:bg-red-100 dark:bg-red-950/30 dark:hover:bg-red-950/60"
      : recovered
        ? "bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/30 dark:hover:bg-amber-950/60"
        : "hover:bg-gray-50 dark:hover:bg-gray-900";

  return (
    <div
      id={spanRowDomId(span.spanId)}
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={row.hasChildren ? row.expanded : undefined}
      aria-selected={selected}
      aria-setsize={row.siblings}
      aria-posinset={row.position}
      aria-label={`${span.name}, ${span.kind}${failed ? ", failed" : ""}${recovered ? ", failed, recovered" : ""}${
        served ? ", served from recording" : ""
      }${unpriced === null ? "" : `, unpriced: ${unpriced}`}, ${formatDuration(span.durationMs)}`}
      data-span-id={span.spanId}
      onClick={onClick}
      style={style}
      className={`absolute left-0 right-0 top-0 flex cursor-pointer items-center text-sm ${background} ${
        active ? "outline-2 -outline-offset-2 outline-indigo-500" : ""
      }`}
    >
      <div
        className="relative flex w-[max(45%,min(340px,70%))] shrink-0 items-center gap-1.5 pr-2"
        style={{ paddingLeft: indentPx(depth) }}
      >
        {row.hasChildren ? (
          <button
            type="button"
            tabIndex={-1}
            aria-label={row.expanded ? `Collapse ${span.name}` : `Expand ${span.name}`}
            onClick={(event) => {
              event.stopPropagation();
              onToggle();
            }}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-xs text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
          >
            {row.expanded ? "▾" : "▸"}
          </button>
        ) : (
          <span className="w-4 shrink-0" />
        )}
        <DepthMarker depth={depth} />
        <KindIcon kind={span.kind} />
        <span
          className={`truncate max-sm:text-[13px] ${
            failed ? "font-semibold text-red-700 dark:text-red-400" : recovered ? "text-amber-800 dark:text-amber-300" : ""
          }`}
          title={span.name}
        >
          {span.name}
        </span>
        {failed && (
          <span aria-hidden="true" className="shrink-0 text-xs font-bold text-red-700 dark:text-red-400" title="Failed">
            ✕
          </span>
        )}
        {/* The row's accessible name already says "recovered" and "served". */}
        {recovered && <RecoveredBadge hidden />}
        {served && <ServedBadge hidden />}
        {outside && (
          <span
            aria-hidden="true"
            className="shrink-0 text-xs text-amber-700 dark:text-amber-400"
            title="Runs outside its parent's time span (async work or clock skew)"
          >
            ⚠
          </span>
        )}
        {unpriced !== null && (
          <span
            aria-hidden="true"
            data-unpriced-call=""
            className="shrink-0 rounded border border-gray-300 px-1 text-[10px] leading-4 text-gray-500 dark:border-gray-600 dark:text-gray-400"
            title={`Left out of the trace's cost: ${unpriced}`}
          >
            no $
          </span>
        )}
        <span className="ml-auto shrink-0 text-xs text-gray-600 dark:text-gray-400">
          {formatDuration(span.durationMs)}
        </span>
      </div>
      <div className={`h-full flex-1 px-2 ${selected ? "bg-tape-selected" : "bg-tape"}`} aria-hidden="true">
        <div className="relative h-full">
          <div
            className={`absolute top-1/2 h-4 -translate-y-1/2 ${
              failed ? "bg-coral" : recovered ? "bg-[#ffd9a3]" : kindStyle(span.kind).bar
            }`}
            style={{ left: `${bar.leftPct}%`, width: `${bar.widthPct}%` }}
          />
        </div>
      </div>
    </div>
  );
}
