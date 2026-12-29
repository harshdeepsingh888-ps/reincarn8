import { render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";

import type { FetchLike } from "../api/client";
import type { TraceSummary } from "../api/types";
import { AppProviders } from "../connection/ConnectionProvider";
import {
  API_KEY_STORAGE_KEY,
  SERVER_URL_STORAGE_KEY,
  type KeyValueStorage,
} from "../connection/storage";
import { DETAILS_BESIDE_TREE, REDUCED_MOTION } from "../lib/details-in-view";
import { routes } from "../routes";
// The routes load these pages lazily. Loaded here, the import resolves from
// the module cache, so a test's first findBy does not wait on a cold
// transform of the whole page.
import "../pages/DiffPage";
import "../pages/SharedRunPage";
import "../pages/settings/SettingsPage";
import "../pages/TestRunPage";
import "../pages/TestRunsPage";
import "../pages/TraceDetailPage";

export const TEST_BASE_URL = "http://reincarn8.test";
export const TEST_KEY = "at_test_0123456789abcdef";

export function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

/** Storage as it is after a successful connect. */
export function connectedStorage() {
  return memoryStorage({ [SERVER_URL_STORAGE_KEY]: TEST_BASE_URL, [API_KEY_STORAGE_KEY]: TEST_KEY });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export interface FetchCall {
  url: URL;
  init: RequestInit;
}

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

/**
 * A fetch that answers by path. Each call is recorded; a path with no
 * handler fails the test loudly with a 599.
 */
export function fakeFetch(handlers: Record<string, Handler>): FetchLike & { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const handler = handlers[url.pathname];
    if (handler === undefined && url.pathname === "/api/session") {
      // A server without accounts, unless the test says otherwise. Asked by the page itself, so not among its calls.
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found." } }, 404);
    }
    calls.push({ url, init });
    if (handler === undefined) {
      return jsonResponse({ error: { code: "TEST", message: `no handler for ${url.pathname}` } }, 599);
    }
    return handler(url, init);
  };
  return Object.assign(fetchImpl, { calls });
}

export function renderApp(
  path: string,
  { fetchImpl, storage }: { fetchImpl: FetchLike; storage: KeyValueStorage },
) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const view = render(
    <AppProviders storage={storage} fetchImpl={fetchImpl} retryDelayMs={0}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { router, ...view };
}

export function traceSummary(overrides: Partial<TraceSummary> = {}): TraceSummary {
  return {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    name: "weather-agent",
    rootSpanId: "00f067aa0ba902b7",
    status: "ok",
    startTime: "2026-01-15T09:30:00.000Z",
    endTime: "2026-01-15T09:30:07.250Z",
    durationMs: 7250,
    spanCount: 5,
    errorCount: 1,
    inputTokens: 412,
    outputTokens: 38,
    costUsd: 0.001806,
    updatedAt: "2026-01-15T09:30:08.000Z",
    replayOf: null,
    ...overrides,
  };
}

export interface FakeScreen {
  /** Every element the page was scrolled to, by its accessible name. */
  scrolls: Array<{ to: string | null } & ScrollIntoViewOptions>;
  restore(): void;
}

/** A screen of one column or two, with or without reduced motion, that records what is scrolled into view. */
export function fakeScreen({ oneColumn, reducedMotion = false }: { oneColumn: boolean; reducedMotion?: boolean }): FakeScreen {
  const saved = { matchMedia: window.matchMedia, scrollIntoView: Element.prototype.scrollIntoView };
  const scrolls: FakeScreen["scrolls"] = [];
  const matching = [...(oneColumn ? [] : [DETAILS_BESIDE_TREE]), ...(reducedMotion ? [REDUCED_MOTION] : [])];
  window.matchMedia = (media) => Object.assign(saved.matchMedia(media), { matches: matching.includes(media) });
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element, options?: boolean | ScrollIntoViewOptions) {
    scrolls.push({ to: this.getAttribute("aria-label"), ...(typeof options === "object" ? options : {}) });
  };
  return {
    scrolls,
    restore: () => {
      window.matchMedia = saved.matchMedia;
      Element.prototype.scrollIntoView = saved.scrollIntoView;
    },
  };
}

/**
 * jsdom does not scroll or lay out: keep a scroll offset per element, fire
 * "scroll" on scrollTo, and give a tree the height of its virtual content,
 * as a browser does, so a virtualized tree can scroll to a row. Returns the
 * function that puts jsdom's own behaviour back.
 */
export function fakeTreeScrolling(): () => void {
  const offsets = new WeakMap<Element, number>();
  const saved = {
    scrollHeight: Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight"),
    scrollTop: Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop"),
    scrollTo: Element.prototype.scrollTo,
  };
  Object.defineProperty(Element.prototype, "scrollHeight", {
    configurable: true,
    get(this: Element) {
      const content = this.getAttribute("role") === "tree" ? this.firstElementChild : null;
      return content instanceof HTMLElement ? Number.parseFloat(content.style.height) || 0 : 0;
    },
  });
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) {
      return offsets.get(this) ?? 0;
    },
    set(this: Element, value: number) {
      offsets.set(this, value);
    },
  });
  Element.prototype.scrollTo = function scrollTo(this: Element, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.top !== undefined) {
      this.scrollTop = options.top;
      this.dispatchEvent(new Event("scroll"));
    }
  };
  return () => {
    for (const name of ["scrollHeight", "scrollTop"] as const) {
      const descriptor = saved[name];
      if (descriptor === undefined) Reflect.deleteProperty(Element.prototype, name);
      else Object.defineProperty(Element.prototype, name, descriptor);
    }
    Element.prototype.scrollTo = saved.scrollTo;
  };
}
