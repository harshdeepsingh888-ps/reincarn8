import { useLocation } from "react-router";

import { LIST_PATH } from "./list-path";

/** A page of the viewer, never an address (//host). */
const isPage = (value: unknown): value is string => typeof value === "string" && /^\/(?![/\\])/.test(value);

/** Where a visitor was going when they were sent to connect or sign in. */
export function useDestination(): string {
  const from = (useLocation().state as { from?: unknown } | null)?.from;
  return isPage(from) ? from : LIST_PATH;
}

/** Of this tab, so that it is still there after a sign-in that leads over another site. */
const STORAGE_KEY = "reincarn8.destination";

/** Remembers it for takeDestination. The list is where one goes without. */
export function keepDestination(destination: string): void {
  try {
    if (destination !== LIST_PATH) {
      window.sessionStorage.setItem(STORAGE_KEY, destination);
    }
  } catch {
    // Without storage they arrive at the list.
  }
}

export function takeDestination(): string {
  try {
    const kept = window.sessionStorage.getItem(STORAGE_KEY);
    window.sessionStorage.removeItem(STORAGE_KEY);
    return isPage(kept) ? kept : LIST_PATH;
  } catch {
    return LIST_PATH;
  }
}
