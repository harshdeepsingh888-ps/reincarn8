import type { Usage } from "../api/account";

/** Which limit a workspace has reached, or its server, so that it records nothing now; null while it records. The one its people can do least about first. */
export function reachedLimit({ steps, bytes, limits, serverFull }: Usage): "server" | "steps" | "space" | null {
  if (serverFull) {
    return "server";
  }
  if (limits.steps !== null && steps >= limits.steps) {
    return "steps";
  }
  return limits.bytes !== null && bytes >= limits.bytes ? "space" : null;
}

const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

/** The day a workspace's steps count from zero again: "1 January", for 2026-12. */
export function nextMonth(month: string): string {
  const [year = 1970, number = 1] = month.split("-").map(Number);
  // Months of a Date count from 0: this is the one after.
  return DAY.format(new Date(Date.UTC(year, number, 1)));
}
