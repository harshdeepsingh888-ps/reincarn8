import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, test } from "vitest";

import { AppLayout as DemoAppLayout } from "../demo/DemoAppLayout";
import { connectedStorage, fakeFetch, jsonResponse, renderApp, traceSummary } from "../test/helpers";
import { exampleOutline, TRACE_ID } from "../test/spans";

function server() {
  return fakeFetch({
    "/v1/traces": () => jsonResponse({ traces: [traceSummary({ traceId: TRACE_ID, name: "weather-agent" })], nextCursor: null }),
    [`/v1/traces/${TRACE_ID}`]: () => jsonResponse(exampleOutline()),
  });
}

test("following a link gives the focus to the new page, not to nothing", async () => {
  const user = userEvent.setup();
  renderApp("/", { fetchImpl: server(), storage: connectedStorage() });
  const link = await screen.findByRole("link", { name: /weather-agent/ });
  // The first page leaves the focus where the browser starts: at the top.
  expect(document.body).toHaveFocus();

  link.focus();
  await user.keyboard("{Enter}");
  const back = await screen.findByRole("link", { name: "← Traces" });
  const page = screen.getByRole("main");
  await waitFor(() => expect(page).toHaveFocus());

  // Tab goes on to the page's first link, and the page can no longer be focused, by a click for one.
  await user.tab();
  expect(back).toHaveFocus();
  expect(page).not.toHaveAttribute("tabindex");

  await user.keyboard("{Enter}");
  await screen.findByRole("heading", { level: 1, name: "Traces" });
  await waitFor(() => expect(page).toHaveFocus());

  // The window going to the back does not take it away: the element with the focus stays the same.
  fireEvent.blur(page);
  expect(page).toHaveFocus();
  expect(page).toHaveAttribute("tabindex", "-1");
});

test("a link that stays, in the header, keeps the focus", async () => {
  const user = userEvent.setup();
  renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server(), storage: connectedStorage() });
  await screen.findByRole("link", { name: "← Traces" });
  const home = screen.getByRole("link", { name: "Reincarn8" });
  home.focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("heading", { level: 1, name: "Traces" });
  expect(home).toHaveFocus();
});

test("the demo's layout does the same", async () => {
  const user = userEvent.setup();
  const router = createMemoryRouter(
    [{ element: <DemoAppLayout />, children: [{ path: "/a", element: <a href="/b" onClick={(event) => { event.preventDefault(); void router.navigate("/b"); }}>to b</a> }, { path: "/b", element: <p>b</p> }] }],
    { initialEntries: ["/a"] },
  );
  render(<RouterProvider router={router} />);
  screen.getByRole("link", { name: "to b" }).focus();
  await user.keyboard("{Enter}");
  await screen.findByText("b");
  await waitFor(() => expect(screen.getByRole("main")).toHaveFocus());
});
