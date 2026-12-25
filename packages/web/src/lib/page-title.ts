import { useEffect } from "react";

import type { TraceSummary } from "../api/types";

/** What a trace's page is called: its name, and whether it is a replay, which has its source's name. */
export function tracePageName(trace: Pick<TraceSummary, "name" | "replayOf">): string {
  const name = trace.name ?? "Unnamed trace";
  return trace.replayOf === null ? name : `${name} (replay)`;
}

/** What the comparison of two traces is called. */
export function diffPageName(base: Pick<TraceSummary, "name">, head: Pick<TraceSummary, "name">): string {
  const [from, to] = [base.name ?? "unnamed trace", head.name ?? "unnamed trace"];
  return from === to ? `Compare ${from} runs` : `Compare ${from} and ${to}`;
}

/** The tab's title for a page. */
export function pageTitle(name: string): string {
  return `${name} · Reincarn8`;
}

/** Sets the tab's title; null, while the page does not know its name yet, leaves it as it is. */
export function usePageTitle(name: string | null): void {
  useEffect(() => {
    if (name !== null) {
      document.title = pageTitle(name);
    }
  }, [name]);
}
