import { Link, useNavigate } from "react-router";

import { useTestRuns } from "../api/queries";
import type { TestRunSummary } from "../api/types";
import { Ago } from "../components/Ago";
import { CodePanel } from "../components/CodePanel";
import { ErrorState } from "../components/ErrorState";
import { TestResultMark } from "../components/TestResultMark";
import { useApiClient } from "../connection/ConnectionProvider";
import { cliBaseUrl } from "../lib/make-test";
import { usePageTitle } from "../lib/page-title";
import { PATHS } from "../lib/paths";
import { DOCS_REF } from "../lib/repo";
import { SITE_URL } from "../lib/site";
import { resultInWords, whereInWords } from "../lib/test-runs";
import { fromMd, SettingsTable } from "./settings/parts";

const headCell = "py-2.5 pr-6 font-semibold";
const cell = "py-3 pr-6";
const linkClass = "text-indigo-600 underline dark:text-indigo-400";

/** What the project's cassette tests came to in CI, each time they ran. */
export function TestRunsPage() {
  usePageTitle("Tests");
  const list = useTestRuns();
  const testRuns = list.data?.pages.flatMap((page) => page.testRuns) ?? [];
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-[28px]">Tests</h1>
        <p className="max-w-[62ch] text-[15px] text-gray-600 dark:text-gray-400">What your cassette tests came to in CI, each time they ran.</p>
      </div>
      {list.isPending ? (
        <p role="status" className="py-8 text-sm text-gray-600 dark:text-gray-400">
          Loading…
        </p>
      ) : list.isError && testRuns.length === 0 ? (
        <ErrorState title="Could not load the tests" error={list.error} what="Tests" onRetry={() => void list.refetch()} />
      ) : testRuns.length === 0 ? (
        <NoTestRuns />
      ) : (
        <>
          <SettingsTable
            caption="Test runs, newest first"
            head={
              <>
                <th scope="col" className={headCell}>Result</th>
                <th scope="col" className={`${headCell} w-full`}>Change</th>
                <th scope="col" className={`${headCell} ${fromMd}`}>Branch</th>
                <th scope="col" className={`py-2.5 font-semibold ${fromMd}`}>When</th>
              </>
            }
          >
            {testRuns.map((run) => (
              <Row key={run.id} run={run} />
            ))}
          </SettingsTable>
          <div className="flex flex-col items-center gap-2 text-sm">
            {list.isFetchNextPageError && <ErrorState title="Could not load more" error={list.error} what="Tests" />}
            {list.hasNextPage && (
              <button type="button" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage} className="key">
                {list.isFetchingNextPage ? "Loading…" : "Load older ones"}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Row({ run }: { run: TestRunSummary }) {
  const navigate = useNavigate();
  const href = `${PATHS.tests}/${run.id}`;
  return (
    <tr
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest("a")) {
          void navigate(href);
        }
      }}
      className="cursor-pointer align-top hover:bg-gray-100 dark:hover:bg-gray-900"
    >
      <td className={`${cell} whitespace-nowrap`}>
        <TestResultMark failed={run.failed > 0}>{run.failed > 0 ? resultInWords(run) : `${run.passed} passed`}</TestResultMark>
      </td>
      <th scope="row" className={`${cell} font-semibold [overflow-wrap:anywhere]`}>
        <Link to={href} aria-label={`${run.title ?? whereInWords(run) ?? "Test run"}: ${resultInWords(run)}`} className="hover:underline">
          {run.title ?? whereInWords(run) ?? "Test run"}
        </Link>
        <span className="mt-0.5 block text-sm font-normal text-gray-600 md:hidden dark:text-gray-400">
          {run.branch !== null && `${run.branch}, `}
          <Ago time={run.createdAt} />
        </span>
      </th>
      <td className={`${cell} ${fromMd} min-w-32 [overflow-wrap:anywhere]`}>{run.branch ?? "—"}</td>
      <td className={`py-3 ${fromMd} whitespace-nowrap`}>
        <Ago time={run.createdAt} />
      </td>
    </tr>
  );
}

/** How to get the first one here. */
function NoTestRuns() {
  const { baseUrl } = useApiClient();
  const lines = `- uses: harshdeepsingh888-ps/reincarn8/actions/replay-tests@${DOCS_REF}
  with:
    command: npm test
    server: ${cliBaseUrl(baseUrl) ?? "http://127.0.0.1:4000"}
    api-key: \${{ secrets.REINCARN8_API_KEY }}`;
  return (
    <div className="flex max-w-[760px] flex-col gap-5 pt-2">
      <p>
        None have come in yet. A cassette test replays a recorded run and fails when your agent does something else: open a run that went well and press <b>Make this a test</b>.
      </p>
      <div className="flex flex-col gap-2.5">
        <h2 className="text-[22px]">Send them from GitHub Actions</h2>
        <p className="text-gray-600 dark:text-gray-400">
          Add this step after the one that installs your packages, and save an API key of this project as the secret <code>REINCARN8_API_KEY</code>. GitHub must be able to reach this server.
        </p>
        <CodePanel title="A step of your workflow" text={lines} copy="Copy" copyLabel="Copy the step" />
      </div>
      <p className="text-[15px] text-gray-600 dark:text-gray-400">
        With another CI?{" "}
        <a href={`${SITE_URL}docs/testing#keep-the-results`} target="_blank" rel="noreferrer" className={linkClass}>
          See the docs
        </a>
      </p>
    </div>
  );
}
