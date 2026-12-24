import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test } from "vitest";

import type { TraceOutline } from "../api/types";
import { spanRowDomId } from "../components/SpanTree";
import { connectedStorage, fakeFetch, fakeScreen, jsonResponse, renderApp, type FakeScreen } from "../test/helpers";
import { exampleOutline, TRACE_ID } from "../test/spans";

const FAILED = "a000000000000003";
const PATH = `/traces/${TRACE_ID}`;
const DETAILS = { to: "Selected span", behavior: "smooth", block: "start" };

let shown: FakeScreen;
afterEach(() => shown.restore());

async function open(options: Parameters<typeof fakeScreen>[0], path = PATH, outline: TraceOutline = exampleOutline()) {
  shown = fakeScreen(options);
  const { router } = renderApp(path, {
    fetchImpl: fakeFetch({
      [PATH.replace("/traces", "/v1/traces")]: () => jsonResponse(outline),
      "/v1/traces": () => jsonResponse({ traces: [], nextCursor: null }),
    }),
    storage: connectedStorage(),
  });
  const tree = await screen.findByRole("tree", { name: "Spans" });
  const rows = within(tree).getAllByRole("treeitem");
  return { user: userEvent.setup(), router, tree, rows, selected: () => router.state.location.search };
}

describe("on a page of one column, where the details are below the tree", () => {
  test("a tapped span's details scroll into view, again when it is tapped again", async () => {
    const { user, rows, selected } = await open({ oneColumn: true });
    expect(shown.scrolls).toEqual([]);

    await user.click(rows[2] as HTMLElement);
    expect(selected()).toBe(`?span=${FAILED}`);
    await waitFor(() => expect(shown.scrolls).toEqual([DETAILS]));

    await user.click(rows[2] as HTMLElement);
    await waitFor(() => expect(shown.scrolls).toEqual([DETAILS, DETAILS]));
  });

  test.each([
    ["Enter", "{Enter}"],
    ["Space", " "],
  ])("%s scrolls to the details; the arrow keys before it do not scroll", async (_key, typed) => {
    const { user, tree, selected } = await open({ oneColumn: true });
    act(() => tree.focus());
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{ArrowUp}{ArrowDown}{Home}{End}{Home}{ArrowDown}{ArrowDown}");
    expect(tree).toHaveAttribute("aria-activedescendant", spanRowDomId(FAILED));
    expect(selected()).toBe("");
    expect(shown.scrolls).toEqual([]);

    await user.keyboard(typed);
    expect(selected()).toBe(`?span=${FAILED}`);
    await waitFor(() => expect(shown.scrolls).toEqual([DETAILS]));

    // Moving on in the tree stays put, whatever is selected.
    await user.keyboard("{ArrowDown}{ArrowUp}");
    expect(shown.scrolls).toEqual([DETAILS]);
  });

  test("Jump to first failed span scrolls to its details, though it may be selected already", async () => {
    const { user, selected } = await open({ oneColumn: true });
    const jump = screen.getByRole("button", { name: "Jump to first failed span" });
    await user.click(jump);
    expect(selected()).toBe(`?span=${FAILED}`);
    await waitFor(() => expect(shown.scrolls).toEqual([DETAILS]));
    await user.click(jump);
    await waitFor(() => expect(shown.scrolls).toEqual([DETAILS, DETAILS]));
  });

  test("so does a signal", async () => {
    const { user } = await open({ oneColumn: true }, PATH, {
      ...exampleOutline(),
      signals: [{ kind: "provider_error", spanIds: [FAILED], message: "1 LLM call failed on a provider timeout." }],
    });
    await user.click(screen.getByRole("button", { name: "Provider error" }));
    await waitFor(() => expect(shown.scrolls).toEqual([DETAILS]));
  });

  test("Back to the tree scrolls to the tree and gives it focus, on the selected row", async () => {
    const { user, tree, rows, selected } = await open({ oneColumn: true });
    expect(screen.queryByRole("button", { name: "Back to the tree" })).not.toBeInTheDocument();
    await user.click(rows[2] as HTMLElement);
    await waitFor(() => expect(shown.scrolls).toEqual([DETAILS]));

    await user.click(screen.getByRole("button", { name: "Back to the tree" }));
    expect(shown.scrolls).toEqual([DETAILS, { to: "Span tree and timeline", behavior: "smooth", block: "nearest" }]);
    expect(tree).toHaveFocus();
    expect(tree).toHaveAttribute("aria-activedescendant", spanRowDomId(FAILED));
    expect(selected()).toBe(`?span=${FAILED}`);
  });

  test("a link to a span opens at the top of the page", async () => {
    await open({ oneColumn: true }, `${PATH}?span=${FAILED}`);
    expect(await screen.findByRole("heading", { level: 2, name: /get_weather/ })).toBeInTheDocument();
    expect(shown.scrolls).toEqual([]);
  });

  test("with reduced motion the page moves at once", async () => {
    const { user, rows } = await open({ oneColumn: true, reducedMotion: true });
    await user.click(rows[2] as HTMLElement);
    await waitFor(() => expect(shown.scrolls).toEqual([{ ...DETAILS, behavior: "instant" }]));
  });
});

test("beside the tree the details are in view already, so nothing scrolls", async () => {
  const { user, rows, tree, selected } = await open({ oneColumn: false });
  await user.click(rows[1] as HTMLElement);
  act(() => tree.focus());
  await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
  expect(selected()).toBe("?span=a000000000000004");
  await user.click(screen.getByRole("button", { name: "Jump to first failed span" }));
  expect(selected()).toBe(`?span=${FAILED}`);
  expect(await screen.findByRole("heading", { level: 2, name: /get_weather/ })).toBeInTheDocument();
  expect(shown.scrolls).toEqual([]);
});
