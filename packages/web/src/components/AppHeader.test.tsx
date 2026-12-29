import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import { accountServer, ASHA, run } from "../test/account-server";
import { memoryStorage, renderApp } from "../test/helpers";

function open(path: string) {
  const server = accountServer({ user: ASHA, answers: { "/v1/traces": () => Response.json({ traces: [run()], nextCursor: null }) } });
  return { user: userEvent.setup(), ...renderApp(path, { fetchImpl: server.fetchImpl, storage: memoryStorage() }) };
}

const heading = (name: string) => screen.findByRole("heading", { level: 1, name });
const menuKey = (name: "Menu" | "Close") => screen.getByRole("button", { name });
const main = () => within(screen.getByRole("navigation", { name: "Main" }));

describe("the app's menu", () => {
  test("leads to the docs and the website, each in a tab of its own", async () => {
    open("/");
    await heading("Traces");
    for (const [name, href] of [
      ["Docs", "https://harshdeepsingh888-ps.github.io/reincarn8/docs"],
      ["Reincarn8 website", "https://harshdeepsingh888-ps.github.io/reincarn8/"],
    ] as const) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
    }
  });

  test("marks the page one is on, and Traces for a run", async () => {
    const { user, router } = open("/settings/usage");
    await heading("Usage");
    expect(main().getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page").map(({ textContent }) => textContent)).toEqual(["Usage"]);
    await user.click(main().getByRole("link", { name: "Alerts" }));
    await heading("Alerts");
    expect(main().getByRole("link", { name: "Usage" })).not.toHaveAttribute("aria-current");
    await router.navigate(`/traces/${run().traceId}`);
    await waitFor(() => expect(main().getByRole("link", { name: "Traces" })).toHaveAttribute("aria-current", "page"));
  });

  test("on a narrow screen a key opens it; a page chosen in it, the key and Escape close it", async () => {
    const { user } = open("/");
    await heading("Traces");
    expect(menuKey("Menu")).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById(menuKey("Menu").getAttribute("aria-controls") ?? "")).toContainElement(main().getByRole("link", { name: "Usage" }));
    await user.click(menuKey("Menu"));
    expect(menuKey("Close")).toHaveAttribute("aria-expanded", "true");
    await user.click(main().getByRole("link", { name: "Usage" }));
    await heading("Usage");
    expect(menuKey("Menu")).toHaveAttribute("aria-expanded", "false");
    // The link went with the menu, so the page has the focus.
    await waitFor(() => expect(screen.getByRole("main")).toHaveFocus());

    // The page one is on, too.
    await user.click(menuKey("Menu"));
    await user.click(main().getByRole("link", { name: "Usage" }));
    expect(menuKey("Menu")).toHaveAttribute("aria-expanded", "false");

    await user.click(menuKey("Menu"));
    await user.click(menuKey("Close"));
    await user.click(menuKey("Menu"));
    await user.tab();
    await user.keyboard("{Escape}");
    expect(menuKey("Menu")).toHaveFocus();
    expect(menuKey("Menu")).toHaveAttribute("aria-expanded", "false");
  });
});
