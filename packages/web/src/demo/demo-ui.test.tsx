import { render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import * as RealAccountRoutes from "../account-routes";
import * as RealAppLayout from "../components/AppLayout";
import * as RealDialog from "../components/Dialog";
import * as RealDocLink from "../components/DocLink";
import * as RealExtras from "../components/Extras";
import * as RealListPath from "../lib/list-path";
import * as RealRepo from "../lib/repo";
import * as RealConnectPage from "../pages/ConnectPage";
import * as DemoAccountRoutes from "./account-routes";
import * as DemoAppLayout from "./DemoAppLayout";
import * as DemoConnectPage from "./DemoConnectPage";
import * as DemoDialog from "./DemoDialog";
import * as DemoDocLink from "./DemoDocLink";
import * as DemoExtras from "./DemoExtras";
import { NEEDS_SERVER, SETUP_URL } from "./demo-links";
import * as DemoListPath from "./list-path";
import * as DemoRepo from "./repo";

describe("the demo build's swapped modules", () => {
  it("export what the modules they replace export, so every import still resolves", () => {
    const names = (module: object) => Object.keys(module).sort();
    // ConnectPage's module also exports describeConnectError, which only its own tests import.
    expect(names(DemoAccountRoutes)).toEqual(names(RealAccountRoutes));
    expect(names(DemoAppLayout)).toEqual(names(RealAppLayout));
    expect(names(DemoDialog)).toEqual(names(RealDialog));
    expect(names(DemoDocLink)).toEqual(names(RealDocLink));
    expect(names(DemoRepo)).toEqual(names(RealRepo));
    expect(names(DemoConnectPage)).toEqual(names(RealConnectPage).filter((name) => name !== "describeConnectError"));
    expect(names(DemoListPath)).toEqual(names(RealListPath));
    // resetGuide is for tests.
    expect(names(DemoExtras).filter((name) => name !== "resetGuide")).toEqual(names(RealExtras));
  });

  it("the list is at / in the viewer, and at /traces in the demo, after the landing page", () => {
    expect(RealListPath.LIST_PATH).toBe("/");
    expect(DemoListPath.LIST_PATH).toBe("/traces");
  });

  it("the docs open on this site, by the name they have there, and in a tab of their own", () => {
    render(<DemoDocLink.DocLink file="REPLAY.md" section="what-can-be-replayed" />);
    const link = screen.getByRole("link", { name: "Replay from any step" });
    expect(link).toHaveAttribute("href", "/docs/replay#what-can-be-replayed");
    expect(link).toHaveAttribute("target", "_blank");
    // What the viewer's pages link to besides (components/SpanPanel.tsx).
    expect(DemoRepo.docUrl("OTLP.md", "capturing-prompts-and-responses")).toBe(
      "/docs/opentelemetry#capturing-prompts-and-responses",
    );
    expect(() => DemoRepo.docUrl("RELEASING.md")).toThrow(/not a page of the site/);
  });

  it("the layout says once that this is a demo and where to run your own, and has nothing to disconnect", () => {
    const router = createMemoryRouter(
      [
        {
          element: <DemoAppLayout.AppLayout />,
          children: [{ path: "/traces/:traceId", element: <p>a run</p> }],
        },
      ],
      { initialEntries: ["/traces/1"] },
    );
    render(<RouterProvider router={router} />);

    const banner = screen.getByRole("note", { name: "Demo" });
    expect(banner).toHaveTextContent("Demo: recorded runs, read-only. Run your own in 10 minutes →");
    expect(within(banner).getByRole("link")).toHaveAttribute("href", SETUP_URL);
    expect(screen.getAllByText(/Demo: recorded runs/)).toHaveLength(1);
    expect(screen.getAllByRole("link", { name: /Run your own/ })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
    // The landing page, at the site's base, which is "/" here.
    expect(screen.getByRole("link", { name: "Reincarn8" })).toHaveAttribute("href", "/");
    expect(screen.getByText("a run")).toBeInTheDocument();
  });

  it("a dialog keeps its content and says that its steps need your own server", () => {
    render(
      <DemoDialog.Dialog title="Replay from get_weather" onClose={vi.fn()}>
        <pre>fromSpanId: "b000000000000002"</pre>
      </DemoDialog.Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Replay from get_weather" });
    const note = within(dialog).getByRole("note");
    expect(note).toHaveTextContent(NEEDS_SERVER);
    expect(within(note).getByRole("link", { name: "your own Reincarn8 server" })).toHaveAttribute("href", SETUP_URL);
    expect(within(dialog).getByText('fromSpanId: "b000000000000002"')).toBeInTheDocument();
  });

  it("Connect shows its form turned off, why, and the way back", () => {
    const router = createMemoryRouter(
      [
        { path: "/connect", element: <DemoConnectPage.ConnectPage /> },
        { path: "/traces", element: <p>the list</p> },
      ],
      { initialEntries: ["/connect"] },
    );
    render(<RouterProvider router={router} />);

    expect(screen.getByRole("heading", { name: "Connect to Reincarn8" })).toBeInTheDocument();
    expect(screen.getByRole("note", { name: "Demo" })).toBeInTheDocument();
    expect(screen.getAllByRole("note").filter((note) => note.textContent?.includes(NEEDS_SERVER))).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    expect(screen.getByLabelText("Server URL")).toBeDisabled();
    expect(screen.getByLabelText("API key")).toBeDisabled();
    expect(screen.getByRole("link", { name: "Back to the recorded runs" })).toHaveAttribute("href", "/traces");
  });
});
