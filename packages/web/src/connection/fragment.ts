import { normalizeBaseUrl } from "../api/client";
import { saveConnection, type KeyValueStorage } from "./storage";

/**
 * The link the server prints with its first API key,
 * http://localhost:4000/connect#key=at_..., connects this browser: the
 * key is saved as the Connect form saves it, with this page's origin as
 * the server URL, replacing any key saved before. The fragment never
 * reaches the server, and it is removed at once, with the page moved to
 * the trace list, so the key does not stay in the address bar or in the
 * tab's Back entry. (The browser's own history may still have kept the
 * address it opened.) The key is not checked here: a wrong one gets the 401 every
 * request gets, which sends the user to Connect.
 *
 * Runs once, before the router reads the location. Returns whether the
 * fragment had a key.
 */
export function takeKeyFromFragment(
  location: Pick<Location, "hash" | "origin">,
  history: Pick<History, "replaceState">,
  storage: KeyValueStorage | null,
): boolean {
  if (!location.hash.startsWith("#")) {
    return false;
  }
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has("key")) {
    return false;
  }
  const apiKey = params.get("key")?.trim() ?? "";
  const baseUrl = normalizeBaseUrl(location.origin);
  history.replaceState(null, "", "/");
  if (apiKey === "" || baseUrl === null) {
    return false;
  }
  saveConnection(storage, { baseUrl, apiKey });
  return true;
}
