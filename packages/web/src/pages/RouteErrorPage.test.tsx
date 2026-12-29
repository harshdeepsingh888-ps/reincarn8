import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, test, vi } from "vitest";

import { pageImports, routes } from "../routes";
import { connectedStorage, fakeFetch, renderApp } from "../test/helpers";
import { TRACE_ID } from "../test/spans";
import { isChunkLoadError, RouteErrorPage } from "./RouteErrorPage";

const imports = { ...pageImports };

afterEach(() => {
  cleanup();
  Object.assign(pageImports, imports);
  vi.unstubAllGlobals();
});

const CHUNK_GONE = new TypeError(
  "Failed to fetch dynamically imported module: http://localhost/assets/TraceDetailPage-COvfFfPL.js",
);

describe("a page whose chunk cannot be loaded, in the app's routes", () => {
  // The lazy pages are children of the layout. A lazy() that rejects would
  // leave the layout's outlet empty and never show an errorElement, so the
  // screen has to come from lazyPage.
  test("shows the reload screen inside the layout, and Reload reloads", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    pageImports.traceDetail = () => Promise.reject(CHUNK_GONE);
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: fakeFetch({}), storage: connectedStorage() });

    const main = await screen.findByRole("main");
    expect(
      await within(main).findByRole("heading", { name: "Reincarn8 was updated: reload the page" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("banner")).toBeInTheDocument();
    await userEvent.click(within(main).getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledOnce();
  });

  test("another failure to load the diff page says so, with a way back", async () => {
    pageImports.diff = () => Promise.reject(new Error("boom"));
    renderApp("/diff?base=a&head=b", { fetchImpl: fakeFetch({}), storage: connectedStorage() });

    const main = await screen.findByRole("main");
    expect(await within(main).findByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
    expect(within(main).getByText("boom")).toBeInTheDocument();
    expect(within(main).getByRole("link", { name: "Back to traces" })).toHaveAttribute("href", "/");
  });
});

describe("the error screen for errors a page throws", () => {
  test("is the errorElement of the layout and of each lazy route", () => {
    const layout = routes.find((route) => route.children !== undefined);
    expect(layout?.errorElement).toEqual(<RouteErrorPage />);
    const lazy = layout?.children?.filter((route) => route.lazy !== undefined) ?? [];
    expect(lazy.map((route) => route.path)).toEqual(["/trends", "/tests", "/tests/:testRunId", "/settings/:section", "traces/:traceId", "diff"]);
    for (const route of lazy) {
      expect(route.errorElement).toEqual(<RouteErrorPage />);
    }
  });

  test("shows what a page threw", async () => {
    const Throws = () => {
      throw new Error("render failed");
    };
    const router = createMemoryRouter([{ path: "/", element: <Throws />, errorElement: <RouteErrorPage /> }]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<RouterProvider router={router} />);
    expect(await screen.findByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
    expect(screen.getByText("render failed")).toBeInTheDocument();
    vi.restoreAllMocks();
  });
});

describe("isChunkLoadError", () => {
  test("knows each browser's failed-import message, and only as a TypeError", () => {
    for (const message of [
      "Failed to fetch dynamically imported module: https://example.test/assets/x.js",
      "Importing a module script failed.",
      "error loading dynamically imported module: https://example.test/assets/x.js",
    ]) {
      expect(isChunkLoadError(new TypeError(message))).toBe(true);
      expect(isChunkLoadError(new Error(message))).toBe(false);
    }
    expect(isChunkLoadError(new TypeError("x is not a function"))).toBe(false);
    expect(isChunkLoadError("Importing a module script failed.")).toBe(false);
  });
});
