import { Link, useParams } from "react-router";

import { useTestRun } from "../api/queries";
import type { TestResult, TestRun } from "../api/types";
import { Ago } from "../components/Ago";
import { CopyButton } from "../components/CopyButton";
import { ErrorState } from "../components/ErrorState";
import { TestResultMark } from "../components/TestResultMark";
import { formatDuration } from "../lib/format";
import { usePageTitle } from "../lib/page-title";
import { PATHS } from "../lib/paths";
import { callsInWords, resultInWords, whereInWords } from "../lib/test-runs";
import { amount } from "../lib/words";
import { fromMd, SettingsTable } from "./settings/parts";

const headCell = "py-2.5 pr-6 font-semibold";
const cell = "py-3 pr-6";
const linkClass = "text-indigo-600 underline dark:text-indigo-400";

/** One run of the project's cassette tests: which failed and why, and what is new since the run before it. */
export function TestRunPage() {
  const { testRunId = "" } = useParams();
  const run = useTestRun(testRunId);
  usePageTitle(run.data === undefined ? "Test run" : resultInWords(run.data));
  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link to={PATHS.tests} className="key">
          ← Tests
        </Link>
      </div>
      {run.data !== undefined ? (
        <Shown run={run.data} />
      ) : run.isError ? (
        <ErrorState title="Could not load this test run" error={run.error} what="This test run" onRetry={() => void run.refetch()} />
      ) : (
        <p role="status" className="py-8 text-sm text-gray-600 dark:text-gray-400">
          Loading…
        </p>
      )}
    </div>
  );
}

function Shown({ run }: { run: TestRun }) {
  const { previous } = run;
  const failed = run.tests.filter(({ status }) => status === "failed");
  const others = run.tests.filter(({ status }) => status !== "failed");
  const failedBefore = new Set(previous?.failed);
  const fixed = others.filter(({ name }) => failedBefore.has(name));
  const where = whereInWords(run);
  return (
    <>
      <header className="flex flex-col gap-1.5">
        <h1 className="text-[28px] sm:text-[32px]">{resultInWords(run)}</h1>
        {run.title !== null && <p className="text-lg font-semibold [overflow-wrap:anywhere]">{run.title}</p>}
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-[15px] text-gray-600 [overflow-wrap:anywhere] dark:text-gray-400">
          {where !== null && <span>{where}</span>}
          <Ago time={run.createdAt} />
          {run.url !== null && (
            <a href={run.url} target="_blank" rel="noreferrer" className={linkClass}>
              Open the CI job
            </a>
          )}
          {previous !== null && (
            <Link to={`${PATHS.tests}/${previous.id}`} className={linkClass}>
              The run before{previous.branch !== run.branch && previous.branch !== null && `, on ${previous.branch}`}
            </Link>
          )}
        </p>
        {fixed.length > 0 && (
          <p className="text-[15px] font-semibold text-emerald-700 [overflow-wrap:anywhere] dark:text-emerald-400">
            Fixed since the run before: {fixed.map(({ name }) => name).join(", ")}
          </p>
        )}
      </header>
      {failed.length > 0 && (
        <section aria-label="Tests that failed" className="flex flex-col gap-7">
          {failed.map((test, index) => (
            <Failure key={index} test={test} isNew={previous !== null && !failedBefore.has(test.name)} />
          ))}
        </section>
      )}
      {others.length > 0 && (
        <SettingsTable
          caption="Tests that did not fail"
          head={
            <>
              <th scope="col" className={`${headCell} w-full`}>Test</th>
              <th scope="col" className={headCell}>Result</th>
              <th scope="col" className={`${headCell} ${fromMd}`}>Calls</th>
              <th scope="col" className={"py-2.5 text-right font-semibold"}>Took</th>
            </>
          }
        >
          {others.map((test, index) => (
            <tr key={index}>
              <th scope="row" className={`${cell} font-semibold [overflow-wrap:anywhere]`}>{test.name}</th>
              <td className={`${cell} whitespace-nowrap`}>
                {test.status === "recorded" ? <span title="It made its recording in this run, so it was not checked against one">Recorded</span> : <TestResultMark failed={false}>Passed</TestResultMark>}
              </td>
              <td className={`${cell} ${fromMd} whitespace-nowrap`}>{test.calls === null ? "—" : callsInWords(test.calls)}</td>
              <td className={"py-3 text-right whitespace-nowrap"}>{test.durationMs === null ? "—" : formatDuration(test.durationMs)}</td>
            </tr>
          ))}
        </SettingsTable>
      )}
    </>
  );
}

function Failure({ test, isNew }: { test: TestResult; isNew: boolean }) {
  const facts = [
    ...(test.divergenceCount === null || test.divergenceCount === 0 ? [] : [amount(test.divergenceCount, "difference")]),
    ...(test.calls === null ? [] : [callsInWords(test.calls)]),
    ...(test.durationMs === null ? [] : [formatDuration(test.durationMs)]),
  ];
  return (
    <article className="flex flex-col gap-2.5 border-t-[3px] border-ink pt-3.5 dark:border-gray-300">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span aria-hidden="true" className="font-semibold text-red-700 dark:text-red-300">
          ✕
        </span>
        <h2 className="text-xl [overflow-wrap:anywhere]">{test.name}</h2>
        {isNew && <span className="rounded bg-coral px-1.5 py-0.5 text-xs font-semibold text-ink">New</span>}
        {test.failure !== null && (
          <span className="ml-auto">
            <CopyButton text={test.failure} label={`Copy why ${test.name} failed`}>
              Copy
            </CopyButton>
          </span>
        )}
      </div>
      {facts.length > 0 && <p className="text-[15px] text-gray-600 dark:text-gray-400">{facts.join(" · ")}</p>}
      <pre className="max-h-[420px] overflow-y-auto rounded-lg bg-gray-100 px-4 py-3 text-[13px] leading-[1.7] whitespace-pre-wrap [overflow-wrap:anywhere] dark:bg-gray-900">
        {test.failure ?? "It did not say why."}
      </pre>
    </article>
  );
}
