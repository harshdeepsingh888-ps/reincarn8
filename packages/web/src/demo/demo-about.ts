/** What Reincarn8 does, in one sentence. */
export const WHAT_IT_DOES =
  "Reincarn8 records each step of an AI agent's run, replays it from any step with the steps before it served from the recording, and turns the run into an offline test.";

/**
 * The runs besides the first one to open, and what each shows: the intro's
 * list, and their link previews. A test checks that the demo has them.
 */
export const OTHER_RUNS: ReadonlyArray<{ name: string; shows: string }> = [
  {
    name: "demo-failed-booking",
    shows:
      "a run that fails. book_table timed out three times: the agent retried the first two (recovered) and gave up after the third.",
  },
  { name: "demo-looping-agent", shows: "a run that loops. search_docs ran five times with the same input." },
  { name: "demo-research-agent", shows: "the biggest run, with costs." },
];
