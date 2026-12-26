import { render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, test } from "vitest";

import { useDestination } from "./destination";

function Shown() {
  return <p>{useDestination()}</p>;
}

test.each([
  ["/traces/abc?span=1", "/traces/abc?span=1"],
  ["/", "/"],
  // A browser reads these as other sites.
  ["//example.com/", "/"],
  ["/\\example.com/", "/"],
  ["https://example.com/", "/"],
  [undefined, "/"],
])("from %s, the way on is %s", (from, to) => {
  const router = createMemoryRouter([{ path: "/sign-in", element: <Shown /> }], {
    initialEntries: [{ pathname: "/sign-in", state: { from } }],
  });
  render(<RouterProvider router={router} />);
  expect(screen.getByText(to)).toBeInTheDocument();
});
