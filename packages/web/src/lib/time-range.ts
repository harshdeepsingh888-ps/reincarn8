/** Which runs the list shows by when they started, as its address has it: since a while ago, or between two days. */
export interface TimeRange {
  since: Since | null;
  /** Days of this browser's own time zone, as YYYY-MM-DD. Both count. */
  from: string | null;
  to: string | null;
}

export const ANY_TIME: TimeRange = { since: null, from: null, to: null };

const HOUR_MS = 3_600_000;
export const SINCE = [
  { value: "1h", name: "Last hour", ms: HOUR_MS },
  { value: "24h", name: "Last 24 hours", ms: 24 * HOUR_MS },
  { value: "7d", name: "Last 7 days", ms: 7 * 24 * HOUR_MS },
  { value: "30d", name: "Last 30 days", ms: 30 * 24 * HOUR_MS },
  { value: "90d", name: "Last 90 days", ms: 90 * 24 * HOUR_MS },
] as const;
export type Since = (typeof SINCE)[number]["value"];

/** The start of a day in this browser's time zone; null for what is no day. */
function startOf(day: string | null): Date | null {
  const [, year, month, date] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? "")?.map(Number) ?? [];
  if (year === undefined || month === undefined || date === undefined) {
    return null;
  }
  const start = new Date(year, month - 1, date);
  return start.getMonth() === month - 1 && start.getDate() === date ? start : null;
}

/** A day as an address and a date field have it. */
export function dayOf(time: number): string {
  const date = new Date(time);
  return [String(date.getFullYear()).padStart(4, "0"), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
}

export function readTimeRange(params: URLSearchParams): TimeRange {
  const since = SINCE.find(({ value }) => value === params.get("since"))?.value ?? null;
  if (since !== null) {
    return { ...ANY_TIME, since };
  }
  const day = (name: string) => (startOf(params.get(name)) === null ? null : params.get(name));
  return { since: null, from: day("from"), to: day("to") };
}

export function writeTimeRange(params: URLSearchParams, range: TimeRange): void {
  for (const name of ["since", "from", "to"] as const) {
    const value = range[name];
    if (value === null) {
      params.delete(name);
    } else {
      params.set(name, value);
    }
  }
}

/** The times the server is asked for: from the first on, and before the second. */
export function boundsOf({ since, from, to }: TimeRange, now: number): { from: string | null; to: string | null } {
  if (since !== null) {
    const { ms } = SINCE.find(({ value }) => value === since)!;
    return { from: new Date(now - ms).toISOString(), to: null };
  }
  const end = startOf(to);
  // The next day's start, which a change of the clocks can put 23 or 25 hours later.
  end?.setDate(end.getDate() + 1);
  return { from: startOf(from)?.toISOString() ?? null, to: end?.toISOString() ?? null };
}
