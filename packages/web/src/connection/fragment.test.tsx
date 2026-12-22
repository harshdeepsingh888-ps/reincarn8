import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import { API_KEY_STORAGE_KEY, SERVER_URL_STORAGE_KEY } from "./storage";
import { takeKeyFromFragment } from "./fragment";
import { fakeFetch, jsonResponse, memoryStorage, renderApp, traceSummary } from "../test/helpers";

const KEY = "at_Ab-_0123456789abcdefghijklmnopqrstuvwxyzABCDEF";

/** jsdom's own location and history, at `path`. */
function openAt(path: string) {
  window.history.replaceState(null, "", path);
  return { location: window.location, history: window.history };
}

afterEach(() => {
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("a #key= link", () => {
  test("saves the key as the Connect form does, with the page's origin, and leaves for the trace list with no fragment", () => {
    const storage = memoryStorage();
    const { location, history } = openAt(`/connect#key=${KEY}`);

    expect(takeKeyFromFragment(location, history, storage)).toBe(true);

    expect(storage.data.get(SERVER_URL_STORAGE_KEY)).toBe(window.location.origin);
    expect(storage.data.get(API_KEY_STORAGE_KEY)).toBe(KEY);
    expect(window.location.pathname).toBe("/");
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain(KEY);
  });

  test("replaces a key saved before", () => {
    const storage = memoryStorage({ [SERVER_URL_STORAGE_KEY]: "http://other.test", [API_KEY_STORAGE_KEY]: "at_old" });
    const { location, history } = openAt(`/connect#key=${KEY}`);
    takeKeyFromFragment(location, history, storage);
    expect(storage.data.get(API_KEY_STORAGE_KEY)).toBe(KEY);
    expect(storage.data.get(SERVER_URL_STORAGE_KEY)).toBe(window.location.origin);
  });

  test("does nothing without a key in the fragment; an empty key is removed and not saved", () => {
    const storage = memoryStorage();
    for (const path of ["/traces/abc", "/traces/abc#span=1"]) {
      const { location, history } = openAt(path);
      expect(takeKeyFromFragment(location, history, storage)).toBe(false);
      expect(window.location.pathname + window.location.hash).toBe(path);
    }
    const { location, history } = openAt("/connect#key=");
    expect(takeKeyFromFragment(location, history, storage)).toBe(false);
    expect(window.location.hash).toBe("");
    expect(storage.data.size).toBe(0);
  });

  test("the app then opens the trace list, and the key goes only in the Authorization header", async () => {
    const log = vi.spyOn(console, "log");
    const error = vi.spyOn(console, "error");
    const storage = memoryStorage();
    const { location, history } = openAt(`/connect#key=${KEY}`);
    takeKeyFromFragment(location, history, storage);
    const fetchImpl = fakeFetch({
      "/v1/traces": () => jsonResponse({ traces: [traceSummary()], nextCursor: null }),
    });

    const { router } = renderApp(window.location.pathname, { fetchImpl, storage });

    expect(await screen.findByRole("heading", { name: "Traces" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
    await waitFor(() => expect(fetchImpl.calls.length).toBeGreaterThan(0));
    for (const call of fetchImpl.calls) {
      expect(call.url.origin).toBe(window.location.origin);
      expect(call.url.href).not.toContain(KEY);
      expect(new Headers(call.init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    }
    for (const spy of [log, error]) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY);
    }
  });
});
