import { useId, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

import { ticksFor, type Slot } from "../lib/trends";
import { useWidth } from "../lib/use-width";

export interface Series {
  name: string;
  /** One for each slot; null where there is nothing to say. */
  values: ReadonlyArray<number | null>;
  /** Its colour, as `fill-…`, `stroke-…` and `bg-…`. */
  color: { fill: string; stroke: string; key: string };
}

interface TimeChartProps {
  title: string;
  /** Columns, one series on top of the other from the bottom up, or a line for each. */
  kind: "columns" | "lines";
  slots: readonly Slot[];
  series: readonly Series[];
  format(value: number): string;
  /** Counts have no marks between whole numbers. */
  whole?: boolean;
  /** What else there is to say about a slot, under its values. */
  note?(index: number): string | null;
  children?: ReactNode;
}

const HEIGHT = 168;
const TOP = 10;
const LEFT = 56;
const RIGHT = 14;
const UNDER = 26;

/** A column with its top corners rounded, or a square piece under another. */
function column(x: number, y: number, width: number, height: number, isTop: boolean): string {
  const r = isTop ? Math.min(4, width / 2, height) : 0;
  return `M${x},${y + height}V${y + r}q0,${-r} ${r},${-r}h${width - 2 * r}q${r},0 ${r},${r}V${y + height}Z`;
}

/** A line through the values, broken where there are none. */
function lines(values: ReadonlyArray<number | null>, x: (index: number) => number, y: (value: number) => number): string {
  return values
    .map((value, index) => (value === null ? "" : `${values[index - 1] == null ? "M" : "L"}${x(index).toFixed(1)},${y(value).toFixed(1)}`))
    .join("");
}

/**
 * Numbers over time. The pointer, or the arrow keys, go from one hour or day
 * to the next and show what it has; the page has the same numbers in a table.
 */
export function TimeChart({ title, kind, slots, series, format, whole = false, note, children }: TimeChartProps) {
  const id = useId();
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const [at, setAt] = useState<number | null>(null);
  const shown = at !== null && at < slots.length ? at : null;

  const sums = slots.map((_, index) => (kind === "columns" ? series.reduce((sum, { values }) => sum + (values[index] ?? 0), 0) : Math.max(0, ...series.map(({ values }) => values[index] ?? 0))));
  const ticks = ticksFor(Math.max(0, ...sums), whole);
  const most = ticks.at(-1)!;
  const plot = Math.max(width - LEFT - RIGHT, 40);
  const band = plot / Math.max(slots.length, 1);
  const middle = (index: number) => LEFT + (index + 0.5) * band;
  const y = (value: number) => TOP + HEIGHT * (1 - value / most);
  const thick = Math.max(1, Math.min(24, band - 2, band * 0.72));
  // As many dates as have room, the last one among them.
  const every = Math.ceil(58 / band);

  const words = (index: number) => series.map(({ name, values }) => `${values[index] == null ? "none" : format(values[index])} ${name.toLowerCase()}`).join(", ");
  const point = (event: PointerEvent<HTMLElement>) => {
    const index = Math.floor((event.clientX - event.currentTarget.getBoundingClientRect().left - LEFT) / band);
    setAt(Math.max(0, Math.min(slots.length - 1, index)));
  };
  const press = (event: KeyboardEvent) => {
    const from = shown ?? slots.length - 1;
    const to = { ArrowLeft: from - 1, ArrowDown: from - 1, ArrowRight: from + 1, ArrowUp: from + 1, Home: 0, End: slots.length - 1 }[event.key];
    if (event.key === "Escape") {
      setAt(null);
    } else if (to !== undefined) {
      event.preventDefault();
      setAt(Math.max(0, Math.min(slots.length - 1, to)));
    }
  };

  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-5 gap-y-1">
        <h2 id={id} className="text-[22px]">
          {title}
        </h2>
        {series.length > 1 && (
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-gray-600 dark:text-gray-400">
            {series.map(({ name, color }) => (
              <li key={name} className="flex items-center gap-1.5">
                <span aria-hidden="true" className={`${color.key} ${kind === "columns" ? "size-2.5 rounded-[2px]" : "h-0.5 w-4 rounded-full"}`} />
                {name}
              </li>
            ))}
          </ul>
        )}
      </div>
      {children}
      <div
        ref={ref}
        role="slider"
        tabIndex={0}
        aria-label={`${title}, from ${slots[0]?.long ?? "nowhere"} on`}
        aria-valuemin={0}
        aria-valuemax={Math.max(slots.length - 1, 0)}
        aria-valuenow={shown ?? Math.max(slots.length - 1, 0)}
        aria-valuetext={slots.length === 0 ? "nothing" : `${slots[shown ?? slots.length - 1]?.long}: ${words(shown ?? slots.length - 1)}`}
        onPointerMove={point}
        onPointerDown={point}
        // A finger that is lifted leaves too, and what it pointed to is still to be read.
        onPointerLeave={(event) => event.pointerType !== "touch" && setAt(null)}
        onFocus={(event) => event.currentTarget.matches(":focus-visible") && setAt((was) => was ?? slots.length - 1)}
        onBlur={() => setAt(null)}
        onKeyDown={press}
        className="relative touch-pan-y"
      >
        <svg aria-hidden="true" width={width} height={TOP + HEIGHT + UNDER} className="block overflow-visible">
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={LEFT} x2={width - RIGHT} y1={y(tick)} y2={y(tick)} strokeWidth={1} className={tick === 0 ? "stroke-gray-400 dark:stroke-gray-700" : "stroke-gray-100 dark:stroke-gray-900"} />
              <text x={LEFT - 8} y={y(tick)} dy="0.32em" textAnchor="end" className="fill-gray-600 text-xs tabular-nums dark:fill-gray-400">
                {format(tick)}
              </text>
            </g>
          ))}
          {slots.map((slot, index) =>
            (slots.length - 1 - index) % every === 0 ? (
              <text key={slot.start.getTime()} x={middle(index)} y={TOP + HEIGHT + 18} textAnchor="middle" className="fill-gray-600 text-xs dark:fill-gray-400">
                {slot.short}
              </text>
            ) : null,
          )}
          {shown !== null && kind === "lines" && <line x1={middle(shown)} x2={middle(shown)} y1={TOP} y2={TOP + HEIGHT} strokeWidth={1} className="stroke-gray-400 dark:stroke-gray-600" />}
          {kind === "columns"
            ? slots.map((slot, index) => {
                let under = 0;
                const last = series.findLastIndex(({ values }) => (values[index] ?? 0) > 0);
                return (
                  <g key={slot.start.getTime()} opacity={shown === null || shown === index ? 1 : 0.55}>
                    {series.map(({ name, values, color }, place) => {
                      const value = values[index] ?? 0;
                      if (value <= 0) {
                        return null;
                      }
                      // A gap between two pieces, and never so little that a few of many cannot be seen.
                      const bottom = y(under) - (under > 0 ? 2 : 0);
                      under += value;
                      const height = Math.max(2, bottom - y(under));
                      return <path key={name} d={column(middle(index) - thick / 2, bottom - height, thick, height, place === last)} className={color.fill} />;
                    })}
                  </g>
                );
              })
            : series.map(({ name, values, color }) => (
                <g key={name}>
                  <path d={lines(values, middle, y)} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" className={color.stroke} />
                  {values.map((value, index) =>
                    // The one pointed at, and each that has no line to a neighbour.
                    value !== null && (index === shown || (values[index - 1] == null && values[index + 1] == null)) ? (
                      <circle key={index} cx={middle(index)} cy={y(value)} r={4} strokeWidth={2} className={`${color.fill} stroke-white dark:stroke-gray-950`} />
                    ) : null,
                  )}
                </g>
              ))}
        </svg>
        {shown !== null && (
          <div
            aria-hidden="true"
            style={{ left: Math.max(0, Math.min(middle(shown) + (middle(shown) > width / 2 ? -12 : 12), width)) }}
            className={`pointer-events-none absolute top-1 z-10 rounded-md border border-gray-300 bg-white px-3 py-2 text-[13px] whitespace-nowrap dark:border-gray-700 dark:bg-gray-900 ${
              middle(shown) > width / 2 ? "-translate-x-full" : ""
            }`}
          >
            <p className="text-gray-600 dark:text-gray-400">{slots[shown]!.long}</p>
            {series.map(({ name, values, color }) => (
              <p key={name} className="flex items-center gap-2">
                <span className={`h-0.5 w-3 rounded-full ${color.key}`} />
                <span className="font-semibold">{values[shown] == null ? "—" : format(values[shown])}</span>
                <span className="text-gray-600 dark:text-gray-400">{name}</span>
              </p>
            ))}
            {note?.(shown) != null && <p className="text-gray-600 dark:text-gray-400">{note(shown)}</p>}
          </div>
        )}
      </div>
    </section>
  );
}
