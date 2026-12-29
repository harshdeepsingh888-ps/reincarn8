import { useState } from "react";
import { Link } from "react-router";

import type { ListedSharedRun } from "../../api/account";
import { useSharedRuns } from "../../api/queries";
import { Ago } from "../../components/Ago";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { CopyButton } from "../../components/CopyButton";
import { ErrorState } from "../../components/ErrorState";
import { PageHead } from "../../components/PageHead";
import type { SignedInAccess } from "../../connection/access";
import { useConnection } from "../../connection/ConnectionProvider";
import { usePageTitle } from "../../lib/page-title";
import { sharedRunUrl } from "../../lib/shared-run";
import { cell, fromMd, headCell, Loading, RowGone, SettingsTable } from "./parts";

const nameOf = (run: ListedSharedRun) => run.name ?? "Unnamed run";

/** Every run of the workspace that anyone with a link can read. */
export function SharedRunsSection({ person: { workspace } }: { person: SignedInAccess }) {
  usePageTitle("Shared runs");
  const { accountApi } = useConnection();
  const runs = useSharedRuns(workspace.id);
  const [stopping, setStopping] = useState<ListedSharedRun | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  return (
    <>
      <PageHead title="Shared runs">
        Anyone with one of these links can read that run, without an account. Everyone in this workspace can share a run, on its page,
        and stop any link here.
      </PageHead>
      {gone !== null && <RowGone>{gone}</RowGone>}
      {runs.data !== undefined ? (
        runs.data.length === 0 ? (
          <p className="py-8 text-gray-600 dark:text-gray-400">No run is shared. To share one, open it and choose Share.</p>
        ) : (
          <SettingsTable
            caption="Shared runs, the newest link first"
            head={
              <>
                <th scope="col" className={headCell}>Run</th>
                <th scope="col" className={`${headCell} ${fromMd}`}>Project</th>
                <th scope="col" className={`${headCell} ${fromMd}`}>Shared by</th>
                <th scope="col" className={`${headCell} ${fromMd}`}>When</th>
                <th scope="col" className="w-px">
                  <span className="sr-only">Its link</span>
                </th>
              </>
            }
          >
            {runs.data.map((run) => (
              <SharedRunRow
                key={run.token}
                run={run}
                onStop={() => {
                  setGone(null);
                  setStopping(run);
                }}
              />
            ))}
          </SettingsTable>
        )
      ) : runs.isError ? (
        <ErrorState title="Could not load the shared runs" error={runs.error} what="Shared runs" onRetry={() => void runs.refetch()} />
      ) : (
        <Loading />
      )}
      {stopping !== null && (
        <ConfirmDialog
          title={`Stop sharing ${nameOf(stopping)}?`}
          confirm="Stop sharing"
          keep="Keep it"
          onClose={() => setStopping(null)}
          onConfirm={async () => {
            try {
              await accountApi.stopSharing(stopping.projectId, stopping.traceId);
              setStopping(null);
              setGone(`${nameOf(stopping)} is no longer shared.`);
            } finally {
              // A run that is deleted already is why it can fail.
              void runs.refetch();
            }
          }}
        >
          The link stops working at once, for everyone who has it. The run itself stays. If you share it again, it gets a new link.
        </ConfirmDialog>
      )}
    </>
  );
}

function SharedRunRow({ run, onStop }: { run: ListedSharedRun; onStop(): void }) {
  const by = run.sharedBy ?? "Someone who left";
  return (
    <tr>
      <th scope="row" className={`${cell} font-semibold [overflow-wrap:anywhere]`}>
        <Link to={`/traces/${run.traceId}`} className="text-indigo-600 underline dark:text-indigo-400">
          {run.name ?? <span className="italic">Unnamed run</span>}
        </Link>
        <div className="mt-0.5 flex flex-col text-sm font-normal text-gray-600 md:hidden dark:text-gray-400">
          <span>{run.project}</span>
          <span>
            {by}, <Ago time={run.sharedAt} />
          </span>
        </div>
      </th>
      <td className={`${cell} ${fromMd} [overflow-wrap:anywhere]`}>{run.project}</td>
      <td className={`${cell} ${fromMd} [overflow-wrap:anywhere]`}>{by}</td>
      <td className={`${cell} ${fromMd} whitespace-nowrap`}>
        <Ago time={run.sharedAt} />
      </td>
      <td className="py-3">
        <div className="flex justify-end gap-2 max-sm:flex-col max-sm:items-end">
          <CopyButton text={sharedRunUrl(run.token)} label={`Copy the link to ${nameOf(run)}`}>
            Copy link
          </CopyButton>
          <button type="button" onClick={onStop} aria-label={`Stop sharing ${nameOf(run)}`} className="key small whitespace-nowrap">
            Stop sharing
          </button>
        </div>
      </td>
    </tr>
  );
}
