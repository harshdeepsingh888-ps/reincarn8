import { useId } from "react";

import { ANY_TIME, dayOf, SINCE, type Since, type TimeRange } from "../lib/time-range";

const DAYS = "days";
const DAY_MS = 86_400_000;
const field = "h-9 rounded-md border border-gray-500 bg-white px-2 text-sm dark:bg-gray-900";

interface TimeFilterProps {
  range: TimeRange;
  /** Only these, and no "Any time". Absent: all there are. */
  choices?: readonly Since[];
  onChange(range: TimeRange): void;
}

/** Over the list of runs, and over what is counted of them: when they started. */
export function TimeFilter({ range, choices, onChange }: TimeFilterProps) {
  const id = useId();
  const byDay = range.from !== null || range.to !== null;
  const day = (name: "from" | "to", label: string) => (
    <input
      type="date"
      aria-label={label}
      value={range[name] ?? ""}
      min={name === "to" ? (range.from ?? undefined) : undefined}
      max={name === "from" ? (range.to ?? undefined) : undefined}
      onChange={(event) => onChange({ ...range, [name]: event.target.value === "" ? null : event.target.value })}
      className={field}
    />
  );
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor={id} className="sr-only">
        When they started
      </label>
      <select
        id={id}
        value={byDay ? DAYS : (range.since ?? "")}
        onChange={({ target: { value } }) => {
          const today = Date.now();
          onChange(
            value === DAYS ? { since: null, from: dayOf(today - 6 * DAY_MS), to: dayOf(today) } : { ...ANY_TIME, since: value === "" ? null : (value as Since) },
          );
        }}
        className={`${field} font-semibold`}
      >
        {choices === undefined && <option value="">Any time</option>}
        {SINCE.filter(({ value }) => choices?.includes(value) ?? true).map(({ value, name }) => (
          <option key={value} value={value}>
            {name}
          </option>
        ))}
        <option value={DAYS}>Between days…</option>
      </select>
      {byDay && (
        <div className="flex items-center gap-2">
          {day("from", "First day")}
          <span className="text-sm text-gray-600 dark:text-gray-400">to</span>
          {day("to", "Last day")}
        </div>
      )}
    </div>
  );
}
