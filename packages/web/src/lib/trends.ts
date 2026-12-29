import type { Trends, TrendsBy } from "../api/types";
import { formatDate } from "./format";
import { boundsOf, SINCE, type TimeRange } from "./time-range";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** What Trends shows when its address names no time. */
export const TRENDS_SINCE = "7d";

export interface TrendTimes {
  from: string;
  /** Null: until now. */
  to: string | null;
  by: TrendsBy;
}

/**
 * The times to ask for: whole days of this browser's time zone, or hours
 * where days would be one or two. "The last 7 days" are today, so far, and
 * the six days before it.
 */
export function trendTimes(range: TimeRange, now: number): TrendTimes {
  const { since, from, to } = range;
  if (from !== null || to !== null) {
    const bounds = boundsOf(range, now);
    const end = bounds.to === null ? now : Date.parse(bounds.to);
    const start = bounds.from ?? new Date(end - 30 * DAY_MS).toISOString();
    return { from: start, to: bounds.to, by: end - Date.parse(start) <= 2 * DAY_MS ? "hour" : "day" };
  }
  const { ms } = SINCE.find(({ value }) => value === (since ?? TRENDS_SINCE))!;
  const start = new Date(now);
  if (ms <= DAY_MS) {
    start.setMinutes(0, 0, 0);
    return { from: new Date(start.getTime() - (ms - HOUR_MS)).toISOString(), to: null, by: "hour" };
  }
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (ms / DAY_MS - 1));
  return { from: start.toISOString(), to: null, by: "day" };
}

/** An hour or a day of a chart, with or without runs. */
export interface Slot {
  start: Date;
  /** Under the chart. */
  short: string;
  /** Where there is room for all of it. */
  long: string;
}

export function slotsOf({ from, to, by }: TrendTimes, now: number): Slot[] {
  const end = Math.min(to === null ? now : Date.parse(to), now);
  const slots: Slot[] = [];
  for (let start = new Date(from); start.getTime() < end; ) {
    const day = formatDate(start.toISOString());
    const time = `${String(start.getHours()).padStart(2, "0")}:00`;
    const next = new Date(start);
    if (by === "hour") {
      next.setTime(start.getTime() + HOUR_MS);
    } else {
      // Not 24 hours on the day the clocks change.
      next.setDate(start.getDate() + 1);
    }
    const soFar = next.getTime() > now ? ", so far" : "";
    slots.push({ start, short: by === "hour" ? time : day.replace(/,.*/, ""), long: (by === "hour" ? `${day}, ${time}` : day) + soFar });
    start = next;
  }
  return slots;
}

/** For each slot, the numbers of the runs that started in it; undefined where none did. */
export function inSlots(slots: readonly Slot[], buckets: Trends["buckets"]): Array<Trends["buckets"][number] | undefined> {
  const placed = new Array<Trends["buckets"][number] | undefined>(slots.length).fill(undefined);
  for (const bucket of buckets) {
    const at = Date.parse(bucket.start);
    // The last slot that has begun by then. They are the server's own hours and days, so mostly it begins right then.
    const index = slots.findLastIndex(({ start }) => start.getTime() <= at);
    if (index !== -1) {
      placed[index] = bucket;
    }
  }
  return placed;
}

/** The marks on a chart's axis, from 0 to one that is `most` or more: 2 to 5 round steps. */
export function ticksFor(most: number, whole = false): number[] {
  if (most <= 0) {
    return [0, 1];
  }
  const rough = most / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max([1, 2, 5, 10].map((times) => times * power).find((size) => size >= rough * 0.999)!, whole ? 1 : 0);
  const count = Math.ceil((most / step) * 0.9999);
  return Array.from({ length: count + 1 }, (_, index) => Number((index * step).toPrecision(12)));
}
