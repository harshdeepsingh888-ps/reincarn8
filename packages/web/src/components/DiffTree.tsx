import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, type KeyboardEvent } from "react";

import type { DiffRow, DiffState } from "../api/types";
import { callLabel } from "../lib/call-label";
import { rowName, STATE_LABELS, type NotRunGroup, type VisibleDiffRow } from "../lib/diff-tree";
import { formatDelta, formatDuration } from "../lib/format";
import { indentPx } from "../lib/indent";
import { DepthMarker } from "./DepthMarker";
import { DiffStateBadge } from "./DiffBadges";
import { DivergenceBadge } from "./DivergenceBadge";
import { isMutedRow } from "../lib/divergence";
import { KindIcon } from "./KindIcon";

export const DIFF_ROW_HEIGHT = 28;

export function diffRowDomId(key: string): string {
  return `diff-row-${key}`;
}

export interface DiffScrollTarget {
  key: string;
  /** Changes on every request, so the same row can be scrolled to twice. */
  request: number;
  /** Also moves keyboard focus to the tree, with the row as its active row. */
  focus?: boolean;
}

interface DiffTreeProps {
  rows: VisibleDiffRow[];
  selectedKey: string | null;
  activeKey: string | null;
  firstDivergence: string | null;
  /** Grey out wording-only rows (see isMutedRow). */
  hideWording?: boolean;
  scrollTarget: DiffScrollTarget | null;
  onActiveChange(key: string): void;
  onSelect(key: string): void;
  onToggle(key: string, expanded: boolean): void;
}

/** "get_weather, tool, changed: status, error differ". */
export function diffRowLabel(row: DiffRow, firstDivergence: boolean): string {
  const span = row.head ?? row.base;
  const name =
    row.base !== null && row.head !== null && row.base.name !== row.head.name
      ? `${row.base.name} → ${row.head.name}`
      : rowName(row);
  const changes = row.changes.length > 0 ? `: ${row.changes.join(", ")} differ` : "";
  const divergence = row.divergence === null || row.divergence === undefined ? "" : ` (${row.divergence})`;
  return `${name}, ${span?.kind ?? "span"}, ${STATE_LABELS[row.state]}${changes}${divergence}${
    firstDivergence ? ", first divergence" : ""
  }`;
}

/** A recorded span as the SDKs name a call: `the 3rd llm "chat" call`. */
function spanCall(row: DiffRow, nth: number): string {
  const span = row.base ?? row.head;
  return `${callLabel(span?.kind ?? "span", rowName(row), nth)} call`;
}

/**
 * "The run stopped here: the recording's 3 later spans were not run (from
 * the 3rd llm "chat" call to the 10th tool "lookup" call)": names repeat in
 * a loop, so each is told by its ordinal, as the SDKs' stopped line does.
 */
export function notRunText(group: NotRunGroup): string {
  const first = spanCall(group.first, group.firstNth);
  const last = spanCall(group.last, group.lastNth);
  const spans = group.count === 1 ? "next span was" : `${group.count.toLocaleString("en-US")} later spans were`;
  const range = group.count === 1 ? first : `from ${first} to ${last}`;
  return `The run stopped here: the recording's ${spans} not run (${range})`;
}

const ROW_BACKGROUNDS: Record<DiffState, string> = {
  same: "hover:bg-gray-50 dark:hover:bg-gray-900",
  changed: "bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/30 dark:hover:bg-amber-950/60",
  added: "bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/30 dark:hover:bg-emerald-950/60",
  removed: "bg-red-50 hover:bg-red-100 dark:bg-red-950/30 dark:hover:bg-red-950/60",
  cached: "hover:bg-gray-50 dark:hover:bg-gray-900",
  skipped: "text-gray-500 hover:bg-gray-50 dark:text-gray-400 dark:hover:bg-gray-900",
  not_run: "text-gray-500 hover:bg-gray-50 dark:text-gray-400 dark:hover:bg-gray-900",
};

/**
 * Two traces' spans aligned in one tree, a row per pair. Virtualized like
 * SpanTree, with its keyboard model: focus stays on the tree and moves
 * through aria-activedescendant; arrows move, Right/Left open and close,
 * Enter or Space selects.
 */
export function DiffTree({
  rows,
  selectedKey,
  activeKey,
  firstDivergence,
  hideWording = false,
  scrollTarget,
  onActiveChange,
  onSelect,
  onToggle,
}: DiffTreeProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => DIFF_ROW_HEIGHT,
    overscan: 12,
  });

  const indexByKey = useMemo(() => new Map(rows.map((visible, index) => [visible.row.key, index])), [rows]);

  useEffect(() => {
    if (scrollTarget === null) {
      return;
    }
    const index = indexByKey.get(scrollTarget.key);
    if (index !== undefined) {
      virtualizer.scrollToIndex(index, { align: "auto" });
    }
    if (scrollTarget.focus === true) {
      scrollRef.current?.focus({ preventScroll: true });
    }
    // Only a new request scrolls; row changes alone must not.
  }, [scrollTarget]);

  const activeIndex = activeKey === null ? -1 : (indexByKey.get(activeKey) ?? -1);

  function moveTo(index: number) {
    const visible = rows[index];
    if (visible !== undefined) {
      onActiveChange(visible.row.key);
      virtualizer.scrollToIndex(index, { align: "auto" });
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const current = activeIndex === -1 ? 0 : activeIndex;
    const visible = rows[current];
    let handled = true;

    switch (event.key) {
      case "ArrowDown":
        moveTo(activeIndex === -1 ? 0 : Math.min(current + 1, rows.length - 1));
        break;
      case "ArrowUp":
        moveTo(activeIndex === -1 ? 0 : Math.max(current - 1, 0));
        break;
      case "Home":
        moveTo(0);
        break;
      case "End":
        moveTo(rows.length - 1);
        break;
      case "ArrowRight":
        if (visible?.hasChildren && !visible.expanded) {
          onToggle(visible.row.key, true);
        } else if (visible?.expanded) {
          moveTo(current + 1);
        }
        break;
      case "ArrowLeft":
        if (visible?.expanded) {
          onToggle(visible.row.key, false);
        } else if (visible?.parentKey) {
          const parentIndex = indexByKey.get(visible.parentKey);
          if (parentIndex !== undefined) {
            moveTo(parentIndex);
          }
        }
        break;
      case "Enter":
      case " ":
        if (visible?.notRun !== undefined) {
          onToggle(visible.row.key, !visible.expanded);
        } else if (visible !== undefined) {
          onSelect(visible.row.key);
        }
        break;
      default:
        handled = false;
    }
    if (handled) {
      event.preventDefault();
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex border-b border-gray-200 text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400"
        aria-hidden="true"
      >
        <div className="min-w-0 flex-1 px-2 py-1">Span</div>
        {/* Below sm the name keeps the room: the two durations are in the selected pair's panel. */}
        <div className="hidden w-20 shrink-0 px-2 py-1 text-right sm:block">Base</div>
        <div className="hidden w-20 shrink-0 px-2 py-1 text-right sm:block">Head</div>
        <div className="w-16 shrink-0 px-2 py-1 text-right sm:w-24">Change</div>
      </div>

      <div
        ref={scrollRef}
        role="tree"
        aria-label="Aligned spans"
        tabIndex={0}
        aria-activedescendant={activeKey !== null && activeIndex !== -1 ? diffRowDomId(activeKey) : undefined}
        onKeyDown={onKeyDown}
        className="relative min-h-0 flex-1 overflow-auto"
      >
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {virtualizer.getVirtualItems().map((item) => {
            const visible = rows[item.index];
            if (visible === undefined) {
              return null;
            }
            const key = visible.row.key;
            return (
              <DiffTreeRow
                key={key}
                visible={visible}
                style={{ height: item.size, transform: `translateY(${item.start}px)` }}
                selected={key === selectedKey}
                active={key === activeKey}
                firstDivergence={key === firstDivergence}
                muted={isMutedRow(visible.row, hideWording)}
                onClick={() => {
                  onActiveChange(key);
                  if (visible.notRun !== undefined) {
                    onToggle(key, !visible.expanded);
                  } else {
                    onSelect(key);
                  }
                }}
                onToggle={() => onToggle(key, !visible.expanded)}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

interface DiffTreeRowProps {
  visible: VisibleDiffRow;
  style: { height: number; transform: string };
  selected: boolean;
  active: boolean;
  firstDivergence: boolean;
  /** A wording-only change with wording hidden: unhighlighted, a grey "wording" chip for its state. */
  muted: boolean;
  onClick(): void;
  onToggle(): void;
}

function DiffTreeRow({ visible, style, selected, active, firstDivergence, muted, onClick, onToggle }: DiffTreeRowProps) {
  const { row, depth } = visible;
  if (visible.notRun !== undefined) {
    return <NotRunRow visible={visible} group={visible.notRun} style={style} active={active} onClick={onClick} onToggle={onToggle} />;
  }
  const span = row.head ?? row.base;
  const name = rowName(row);
  const background = selected ? "bg-indigo-100 dark:bg-indigo-950" : ROW_BACKGROUNDS[muted ? "same" : row.state];

  return (
    <div
      id={diffRowDomId(row.key)}
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={visible.hasChildren ? visible.expanded : undefined}
      aria-selected={selected}
      aria-setsize={visible.siblings}
      aria-posinset={visible.position}
      aria-label={diffRowLabel(row, firstDivergence)}
      data-row-key={row.key}
      data-state={row.state}
      data-muted={muted ? "true" : undefined}
      onClick={onClick}
      style={style}
      className={`absolute left-0 right-0 top-0 flex cursor-pointer items-center text-sm ${background} ${
        active ? "outline-2 -outline-offset-2 outline-indigo-500" : ""
      }`}
    >
      {/* A size container: below 30rem the first-divergence badge collapses to a flag, so the name keeps its room. */}
      {/* Clipped, so a badge never lies over the durations. */}
      <div
        className="@container relative flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden pr-2"
        style={{ paddingLeft: indentPx(depth) }}
      >
        {visible.hasChildren ? (
          <button
            type="button"
            tabIndex={-1}
            aria-label={visible.expanded ? `Collapse ${name}` : `Expand ${name}`}
            onClick={(event) => {
              event.stopPropagation();
              onToggle();
            }}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-xs text-gray-500 hover:bg-gray-200 dark:hover:bg-gray-700"
          >
            {visible.expanded ? "▾" : "▸"}
          </button>
        ) : (
          <span className="w-4 shrink-0" />
        )}
        <DepthMarker depth={depth} />
        {/*
          The badges take all the shrinking, clipped, and the name loses nothing until they are gone:
          with a shrink factor a million times the name's, the name's share of a deficit is far below
          a layout unit (1/64 px), so no false ellipsis. Once the badges reach 0, the name shrinks and
          ellipsizes as usual, keeping at least 3rem.
        */}
        <span
          aria-hidden="true"
          data-badges=""
          className="flex min-w-0 shrink-[1000000] items-center gap-1.5 overflow-hidden"
        >
          {muted ? (
            <span className="inline-flex shrink-0 items-center rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-500 dark:bg-gray-800 dark:text-gray-400">
              wording
            </span>
          ) : (
            <>
              <DiffStateBadge state={row.state} short />
              <DivergenceBadge divergence={row.divergence} />
            </>
          )}
          {span !== null && <KindIcon kind={span.kind} />}
        </span>
        <span
          data-span-name=""
          className={`min-w-12 shrink truncate ${row.state === "removed" ? "line-through decoration-red-400" : ""}`}
          title={name}
        >
          {row.base !== null && row.head !== null && row.base.name !== row.head.name ? (
            <>
              {row.base.name} → {row.head.name}
            </>
          ) : (
            name
          )}
        </span>
        {firstDivergence && (
          <span
            aria-hidden="true"
            data-first-divergence=""
            title="first divergence"
            className="shrink-0 rounded bg-indigo-600 px-1.5 text-xs font-semibold text-white"
          >
            <span className="hidden @min-[30rem]:inline">first divergence</span>
            <span className="@min-[30rem]:hidden">⚑</span>
          </span>
        )}
      </div>
      <div
        aria-hidden="true"
        data-duration=""
        className="hidden w-20 shrink-0 px-2 text-right text-xs tabular-nums text-gray-600 sm:block dark:text-gray-400"
      >
        {row.base === null ? "" : formatDuration(row.base.durationMs)}
      </div>
      <div
        aria-hidden="true"
        data-duration=""
        className="hidden w-20 shrink-0 px-2 text-right text-xs tabular-nums text-gray-600 sm:block dark:text-gray-400"
      >
        {row.head === null ? "" : formatDuration(row.head.durationMs)}
      </div>
      <div
        aria-hidden="true"
        data-duration=""
        className="w-16 shrink-0 whitespace-nowrap px-2 text-right text-xs tabular-nums text-gray-600 sm:w-24 dark:text-gray-400"
      >
        {row.base !== null && row.head !== null ? <DurationChange delta={row.deltas.durationMs} /> : ""}
      </div>
    </div>
  );
}

/** A row's change in duration; below sm "no change" is "±0", to fit the narrow column. */
function DurationChange({ delta }: { delta: number | null }) {
  const text = formatDelta(delta, formatDuration);
  if (text !== "no change") {
    return text;
  }
  return (
    <span title={text}>
      <span className="sm:hidden">±0</span>
      <span className="hidden sm:inline">{text}</span>
    </span>
  );
}

/** The one row a run of not_run rows shows as: where a replay stopped, and what it never reached. */
function NotRunRow({
  visible,
  group,
  style,
  active,
  onClick,
  onToggle,
}: {
  visible: VisibleDiffRow;
  group: NotRunGroup;
  style: { height: number; transform: string };
  active: boolean;
  onClick(): void;
  onToggle(): void;
}) {
  const text = notRunText(group);
  return (
    <div
      id={diffRowDomId(visible.row.key)}
      role="treeitem"
      aria-level={visible.depth + 1}
      aria-expanded={visible.expanded}
      aria-setsize={visible.siblings}
      aria-posinset={visible.position}
      aria-label={text}
      data-row-key={visible.row.key}
      data-state="not_run"
      onClick={onClick}
      style={style}
      className={`absolute left-0 right-0 top-0 flex cursor-pointer items-center text-sm ${ROW_BACKGROUNDS.not_run} ${
        active ? "outline-2 -outline-offset-2 outline-indigo-500" : ""
      }`}
    >
      <div className="relative flex min-w-0 flex-1 items-center gap-1.5 pr-2" style={{ paddingLeft: indentPx(visible.depth) }}>
        <button
          type="button"
          tabIndex={-1}
          aria-label={visible.expanded ? "Hide the spans not run" : "Show the spans not run"}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-xs text-gray-500 hover:bg-gray-200 dark:hover:bg-gray-700"
        >
          {visible.expanded ? "▾" : "▸"}
        </button>
        <DepthMarker depth={visible.depth} />
        <span aria-hidden="true" className="contents">
          <DiffStateBadge state="not_run" count={group.count} short />
        </span>
        <span className="truncate italic" title={text}>
          {text}
        </span>
      </div>
    </div>
  );
}
