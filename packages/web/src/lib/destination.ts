import { useLocation } from "react-router";

import { LIST_PATH } from "./list-path";

/** Where a visitor was going when they were sent to connect or sign in: a page of the viewer, never an address (//host). */
export function useDestination(): string {
  const from = (useLocation().state as { from?: unknown } | null)?.from;
  return typeof from === "string" && /^\/(?![/\\])/.test(from) ? from : LIST_PATH;
}
