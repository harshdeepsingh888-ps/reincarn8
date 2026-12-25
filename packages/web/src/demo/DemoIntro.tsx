import type { ReactNode } from "react";
import { Link } from "react-router";

import { useTraceList } from "../api/queries";
import type { TraceSummary } from "../api/types";
import { OTHER_RUNS, WHAT_IT_DOES } from "./demo-about";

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
      <p className="text-base">{WHAT_IT_DOES}</p>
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
