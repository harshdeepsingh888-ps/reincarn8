import { render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import * as RealAppLayout from "../components/AppLayout";
import * as RealDialog from "../components/Dialog";
import * as RealConnectPage from "../pages/ConnectPage";
import * as DemoAppLayout from "./DemoAppLayout";
import * as DemoConnectPage from "./DemoConnectPage";
import * as DemoDialog from "./DemoDialog";
import { NEEDS_SERVER, QUICK_START_URL } from "./demo-links";

describe("the demo build's swapped modules", () => {
  it("export what the modules they replace export, so every import still resolves", () => {
    const names = (module: object) => Object.keys(module).sort();
    // ConnectPage's module also exports describeConnectError, which only its own tests import.
    expect(names(DemoAppLayout)).toEqual(names(RealAppLayout));
    expect(names(DemoDialog)).toEqual(names(RealDialog));
    expect(names(DemoConnectPage)).toEqual(names(RealConnectPage).filter((name) => name !== "describeConnectError"));
  });

  it("the layout shows the banner and a Run your own link where Disconnect is", () => {
    const router = createMemoryRouter([
      { path: "/", element: <DemoAppLayout.AppLayout />, children: [{ index: true, element: <p>the list</p> }] },
    ]);
    render(<RouterProvider router={router} />);

    const banner = screen.getByRole("note", { name: "Demo" });
    expect(banner).toHaveTextContent("Demo: recorded runs, read-only. Run your own in 10 minutes →");
    expect(within(banner).getByRole("link")).toHaveAttribute("href", QUICK_START_URL);
    expect(screen.getByRole("link", { name: "Run your own" })).toHaveAttribute("href", QUICK_START_URL);
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
    expect(screen.getByText("the list")).toBeInTheDocument();
  });

  it("a dialog keeps its content and says that its steps need your own server", () => {
    render(
      <DemoDialog.Dialog title="Replay from get_weather" onClose={vi.fn()}>
        <pre>fromSpanId: "b000000000000002"</pre>
      </DemoDialog.Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Replay from get_weather" });
    expect(within(dialog).getByRole("note")).toHaveTextContent(NEEDS_SERVER);
    expect(within(dialog).getByText('fromSpanId: "b000000000000002"')).toBeInTheDocument();
  });

  it("Connect shows its form turned off, why, and the way back", () => {
    const router = createMemoryRouter(
      [
        { path: "/connect", element: <DemoConnectPage.ConnectPage /> },
        { path: "/", element: <p>the list</p> },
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
    expect(screen.getByRole("link", { name: "Back to the recorded runs" })).toHaveAttribute("href", "/");
  });
});
