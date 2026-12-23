import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, test, vi } from "vitest";

import { routes } from "../routes";
import { isChunkLoadError, RouteErrorPage } from "./RouteErrorPage";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A router whose page at /lazy fails to load with `error`. */
function renderFailingLazyRoute(error: unknown) {
  const router = createMemoryRouter(
    [
      { path: "/", element: <p>Traces</p> },
      {
        path: "/lazy",
        errorElement: <RouteErrorPage />,
        lazy: async () => {
          throw error;
        },
      },
    ],
    { initialEntries: ["/lazy"] },
  );
  render(<RouterProvider router={router} />);
}

describe("a page that fails to load", () => {
  test("a chunk gone after an upgrade asks for a reload, and the button reloads", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    renderFailingLazyRoute(
      new TypeError("Failed to fetch dynamically imported module: http://localhost/assets/DiffPage-Dp9VqtRG.js"),
    );
    expect(await screen.findByRole("heading", { name: "Reincarn8 was updated: reload the page" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledOnce();
  });

  test("any other error says so, with its message and a way back", async () => {
    renderFailingLazyRoute(new Error("boom"));
    expect(await screen.findByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
    expect(screen.getByText("boom")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to traces" })).toHaveAttribute("href", "/");
  });

  test("the app's lazy routes and its layout have this error screen", () => {
    const layout = routes.find((route) => route.children !== undefined);
    expect(layout?.errorElement).toEqual(<RouteErrorPage />);
    const lazy = layout?.children?.filter((route) => route.lazy !== undefined) ?? [];
    expect(lazy.map((route) => route.path)).toEqual(["traces/:traceId", "diff"]);
    for (const route of lazy) {
      expect(route.errorElement).toEqual(<RouteErrorPage />);
    }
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
