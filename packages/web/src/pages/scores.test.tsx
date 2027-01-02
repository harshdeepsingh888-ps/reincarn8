import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import type { RunScore, Score, TraceOutline } from "../api/types";
import { sumUp } from "../lib/scores";
import { accountServer, ASHA, DEV, NEW_SHARED, project, refusal, run, type AccountServer } from "../test/account-server";
import { connectedStorage, fakeFetch, jsonResponse, memoryStorage, renderApp } from "../test/helpers";
import { exampleOutline } from "../test/spans";

const EXAMPLE = exampleOutline();
const TRACE_ID = EXAMPLE.trace.traceId;
const SCORES = `/v1/traces/${TRACE_ID}/scores`;
const REVIEW = `/api/projects/p-default/traces/${TRACE_ID}/review`;

const score = (overrides: Partial<Score> = {}): Score => ({ name: "review", good: false, value: null, note: null, by: ASHA.name, at: new Date().toISOString(), ...overrides });
const outline = (of: RunScore | null | undefined): TraceOutline => ({ ...EXAMPLE, trace: { ...EXAMPLE.trace, score: of } });

/** A server that keeps the scores it is given. */
function server(given: Score[] = [], state: Partial<AccountServer> = {}): AccountServer {
  let scores = given;
  const from = accountServer({
    user: ASHA,
    projects: [project("default", "2026-12-20T00:00:00.000Z")],
    ...state,
    answers: {
      [`/v1/traces/${TRACE_ID}`]: () => jsonResponse(outline(sumUp(scores))),
      [SCORES]: () => jsonResponse({ scores }),
      [REVIEW]: (_url, init) => {
        const others = scores.filter(({ name }) => name !== "review");
        const review = init.method === "PUT" ? [score({ ...(JSON.parse(init.body as string) as Partial<Score>), by: from.user?.name ?? null })] : [];
        scores = [...review, ...others];
        return jsonResponse({ scores });
      },
      "/v1/traces": () => jsonResponse({ traces: [run({ traceId: TRACE_ID, score: sumUp(scores) })], nextCursor: null }),
      ...state.answers,
    },
  });
  return from;
}

function open(path: string, fetchImpl: AccountServer["fetchImpl"], storage = memoryStorage()) {
  return { user: userEvent.setup(), ...renderApp(path, { fetchImpl, storage }) };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const asked = ({ calls }: { calls: AccountServer["calls"] }, path: string) => calls.filter(({ url, init }) => url.pathname === path && init.method === "GET").length;

describe("Good and Bad, on a run's page", () => {
  test("marks a run as bad, asks what was wrong, and the list knows it", async () => {
    const from = server();
    const { user, router } = open(`/traces/${TRACE_ID}`, from.fetchImpl);
    const buttons = within(await screen.findByRole("group", { name: "Was this run good?" }));
    expect(buttons.getAllByRole("button").map((each) => each.getAttribute("aria-pressed"))).toEqual(["false", "false"]);
    // Nobody said anything yet, so nothing to ask for.
    expect(asked(from, SCORES)).toBe(0);

    await user.click(button("Bad"));
    const note = await screen.findByRole("textbox", { name: "Marked as bad. What was wrong?" });
    expect(note).toHaveFocus();
    expect(button("Bad")).toHaveAttribute("aria-pressed", "true");
    await user.type(note, " Paid back in euros.{Control>}{Enter}{/Control}");
    await waitFor(() => expect(button("Edit the note")).toHaveFocus());
    expect(screen.getByText(/says Asha Rao/)).toHaveTextContent("Bad, says Asha Rao, just now: Paid back in euros.");
    expect(from.sent(REVIEW)).toEqual([
      { good: false, note: null },
      { good: false, note: "Paid back in euros." },
    ]);

    await router.navigate("/");
    expect((await screen.findByRole("link", { name: "weather-agent" })).closest("tr")).toHaveTextContent("weather-agent Bad");
    // Back on it, what was said is there.
    await router.navigate(`/traces/${TRACE_ID}`);
    expect(await screen.findByText(/Paid back in euros\./)).toBeInTheDocument();
  });

  test("a good run needs no note; what was said can be taken back", async () => {
    const from = server();
    const { user } = open(`/traces/${TRACE_ID}`, from.fetchImpl);
    await user.click(await screen.findByRole("button", { name: "Good" }));
    expect(await screen.findByText(/says Asha Rao/)).toHaveTextContent("Good, says Asha Rao, just now.");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    // Said already.
    await user.click(button("Good"));
    expect(from.sent(REVIEW)).toHaveLength(1);

    await user.click(button("Add a note"));
    expect(screen.getByRole("textbox", { name: "Marked as good. What was good about it?" })).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(button("Add a note")).toHaveFocus());

    await user.click(button("Take it back"));
    await waitFor(() => expect(button("Good")).toHaveFocus());
    expect(button("Good")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText(/says Asha Rao/)).not.toBeInTheDocument();
    expect(from.changes()).toEqual([`PUT ${REVIEW}`, `DELETE ${REVIEW}`]);
  });

  test("the other way round, one's own words stay to be changed, and someone else's do not", async () => {
    const own = server([score({ note: "Wrong currency." })]);
    const first = open(`/traces/${TRACE_ID}`, own.fetchImpl);
    await screen.findByText(/Wrong currency/);
    await first.user.click(button("Good"));
    expect(await screen.findByRole("textbox", { name: "Marked as good. What was good about it?" })).toHaveValue("Wrong currency.");
    await first.user.clear(screen.getByRole("textbox"));
    await first.user.click(button("Save the note"));
    await screen.findByRole("button", { name: "Add a note" });
    expect(own.sent(REVIEW)).toEqual([
      { good: true, note: "Wrong currency." },
      { good: true, note: null },
    ]);
    first.unmount();

    const theirs = server([score({ note: "Wrong currency." })], { user: DEV });
    const second = open(`/traces/${TRACE_ID}`, theirs.fetchImpl);
    await screen.findByText(/says Asha Rao/);
    await second.user.click(button("Good"));
    expect(await screen.findByText(/says Dev Mehta/)).toHaveTextContent("Good, says Dev Mehta, just now.");
    expect(theirs.sent(REVIEW)).toEqual([{ good: true, note: null }]);
  });

  test("says why it could not be said, and keeps what was there", async () => {
    const full = "This workspace is full. Delete runs to make room.";
    const from = server([], { answers: { [REVIEW]: () => refusal(413, full) } });
    const { user } = open(`/traces/${TRACE_ID}`, from.fetchImpl);
    await user.click(await screen.findByRole("button", { name: "Bad" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(full);
    expect(button("Bad")).toHaveAttribute("aria-pressed", "false");
  });

  test("does not overwrite what it could not read", async () => {
    let works = false;
    const from = server([score({ note: "Wrong currency." })]);
    const scores = from.answers[SCORES]!;
    from.answers[SCORES] = (url, init) => (works ? scores(url, init) : refusal(500, "Broken."));
    const { user } = open(`/traces/${TRACE_ID}`, from.fetchImpl);
    expect(await screen.findByText("Could not load what was said about this run")).toBeInTheDocument();
    await user.click(button("Good"));
    expect(from.changes()).toEqual([]);

    works = true;
    await user.click(button("Retry"));
    expect(await screen.findByText(/Wrong currency/)).toBeInTheDocument();
    expect(button("Good")).toHaveAttribute("aria-disabled", "false");
  });

  test("lists what code said, the bad first, when asked to", async () => {
    const code = { by: null, good: true };
    const from = server([
      score({ ...code, name: "cost", value: 0.00432171 }),
      score({ ...code, name: "right-amount", good: false, value: 0.2, note: "Off by a factor of 100." }),
    ]);
    const { user } = open(`/traces/${TRACE_ID}`, from.fetchImpl);
    const more = await screen.findByRole("button", { name: "2 scores from code, 1 bad" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await user.click(more);
    const list = screen.getByRole("list", { name: "Scores from code" });
    expect(within(list).getAllByRole("listitem").map(({ textContent }) => textContent)).toEqual([
      " Badright-amount0.2just nowOff by a factor of 100.",
      " Goodcost0.004322just now",
    ]);
    // Nobody reviewed it.
    expect(button("Bad")).toHaveAttribute("aria-pressed", "false");
  });

  test("Refresh reads what was said, too", async () => {
    const from = server([score()]);
    const { user } = open(`/traces/${TRACE_ID}`, from.fetchImpl);
    await screen.findByText(/says Asha Rao/);
    from.answers[SCORES] = () => jsonResponse({ scores: [score({ by: DEV.name, note: "It loops." })] });
    await user.click(button("Refresh"));
    expect(await screen.findByText(/It loops\./)).toHaveTextContent("Bad, says Dev Mehta, just now: It loops.");
  });
});

describe("someone who reads with an API key", () => {
  const reading = (of: RunScore | null | undefined) =>
    fakeFetch({
      [`/v1/traces/${TRACE_ID}`]: () => jsonResponse(outline(of)),
      [SCORES]: () => jsonResponse({ scores: [score({ note: "Wrong currency." })] }),
      "/v1/traces": () => jsonResponse({ traces: [], nextCursor: null }),
    });

  test("sees what was said and has nothing to press", async () => {
    open(`/traces/${TRACE_ID}`, reading("bad"), connectedStorage());
    expect(await screen.findByText(/Wrong currency/)).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Was this run good?" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /note|back/ })).not.toBeInTheDocument();
  });

  test.each([null, undefined])("a run without a score, or from a server before them, has nothing about it", async (none) => {
    const fetchImpl = reading(none);
    open(`/traces/${TRACE_ID}`, fetchImpl, connectedStorage());
    expect(await screen.findByRole("tree", { name: "Spans" })).toBeInTheDocument();
    expect(asked(fetchImpl, SCORES)).toBe(0);
  });
});

test("a shared run says nothing of it", async () => {
  const shared = `/api/shared/${NEW_SHARED}`;
  const fetchImpl = fakeFetch({ [shared]: () => jsonResponse(outline(null)) });
  open(`/shared/${NEW_SHARED}`, fetchImpl);
  expect(await screen.findByRole("tree", { name: "Spans" })).toBeInTheDocument();
  expect(screen.queryByRole("group", { name: "Was this run good?" })).not.toBeInTheDocument();
});

describe("the list", () => {
  const filter = () => screen.getByRole("combobox", { name: "Filter by score" });
  const listing = (traces: unknown[]) => fakeFetch({ "/v1/traces": () => jsonResponse({ traces, nextCursor: null }) });

  test("shows only the bad ones when asked to, and keeps that in the address", async () => {
    const fetchImpl = listing([run({ score: "bad" })]);
    const { user, router } = open("/", fetchImpl, connectedStorage());
    await screen.findByRole("table");
    await user.selectOptions(filter(), "Bad");
    await waitFor(() => expect(fetchImpl.calls.at(-1)?.url.searchParams.get("score")).toBe("bad"));
    expect(router.state.location.search).toBe("?score=bad");

    await user.selectOptions(filter(), "Any score");
    await waitFor(() => expect(router.state.location.search).toBe(""));
  });

  test("with none of them, Clear filters shows every run again", async () => {
    const { user, router } = open("/?score=none", listing([]), connectedStorage());
    await user.click(await screen.findByRole("button", { name: "Clear filters" }));
    expect(filter()).toHaveValue("");
    expect(router.state.location.search).toBe("");
  });

  test("does not show runs of a server that knows nothing of scores as if they were", async () => {
    open("/?score=bad", listing([run()]), connectedStorage());
    expect(await screen.findByText(/This server is too old to know which runs are good or bad\. Update it\./)).toBeInTheDocument();
  });
});

describe("what a run's scores come to", () => {
  const code = (good: boolean) => score({ name: "code", good });
  test.each([
    ["nothing without any", [], null],
    ["bad with a bad one", [code(true), score({ name: "b", good: false })], "bad"],
    ["good with only good ones", [code(true)], "good"],
    ["what its review says, whatever the code says", [score({ good: true }), code(false)], "good"],
  ] as const)("%s", (_, scores, expected) => {
    expect(sumUp(scores)).toBe(expected);
  });
});
