import type { ReactNode } from "react";
import { Link } from "react-router";

import { useTraceList } from "../api/queries";
import type { TraceSummary } from "../api/types";

/** The runs besides the first one to open, and what each shows. A test checks that the demo has them. */
export const OTHER_RUNS: ReadonlyArray<{ name: string; shows: string }> = [
  {
    name: "demo-failed-booking",
    shows:
      "a run that fails. book_table timed out three times: the agent retried the first two (recovered) and gave up after the third.",
  },
  { name: "demo-looping-agent", shows: "a run that loops. search_docs ran five times with the same input." },
  { name: "demo-research-agent", shows: "the biggest run, with costs." },
];

const EVERY_RUN = { status: null, q: "" } as const;

const linkClass = "font-medium text-indigo-700 underline dark:text-indigo-300";

/** A run's name, linked once the runs have loaded. */
function RunLink({ run, children }: { run: TraceSummary | undefined; children: ReactNode }) {
  return run === undefined ? (
    <span className="font-medium">{children}</span>
  ) : (
    <Link to={`/traces/${run.traceId}`} className={linkClass}>
      {children}
    </Link>
  );
}

/** Above the demo's list of runs: what Reincarn8 does, which run to open first and why, and what the others show. */
export function DemoIntro() {
  const list = useTraceList(EVERY_RUN);
  const runs = list.data?.pages.flatMap((page) => page.traces) ?? [];
  const replayed = runs.find((run) => run.replayOf !== null)?.replayOf?.traceId;
  const first = runs.find((run) => run.traceId === replayed);
  return (
    <section
      aria-label="About this demo"
      className="mb-4 space-y-2 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm dark:border-gray-800 dark:bg-gray-900/50"
    >
      <p className="text-base">
        Reincarn8 records each step of an AI agent&apos;s run, replays it from any step with the steps before it served
        from the recording, and turns the run into an offline test.
      </p>
      <p>
        <strong>Start here:</strong> <RunLink run={first}>weather-agent</RunLink>, whose first get_weather call timed
        out. Replay the run from that call, then compare the two.
      </p>
      <ul aria-label="Other runs" className="space-y-1 text-gray-700 dark:text-gray-300">
        {OTHER_RUNS.map(({ name, shows }) => (
          <li key={name}>
            <RunLink run={runs.find((run) => run.name === name)}>{name}</RunLink>: {shows}
          </li>
        ))}
      </ul>
    </section>
  );
}
