import { Link } from "react-router";

import { useUsage } from "../api/queries";
import type { SignedInAccess } from "../connection/access";
import { useSignedIn } from "../connection/ConnectionProvider";
import { formatBytes } from "../lib/format";
import { PATHS } from "../lib/paths";
import { nextMonth, reachedLimit } from "../lib/usage";

/** Over the runs of a workspace that is full: why none come in. Nothing otherwise. */
export function LimitNotice() {
  const person = useSignedIn();
  return person === null ? null : <WorkspaceNotice person={person} />;
}

function WorkspaceNotice({ person: { workspace } }: { person: SignedInAccess }) {
  // Not known, it says nothing: the page's own request says what is wrong with the server.
  const { data } = useUsage(workspace.id, { staleTime: 60_000 });
  const reached = data === undefined ? null : reachedLimit(data);
  if (data === undefined || reached === null) {
    return null;
  }
  const canDelete = workspace.role === "owner";
  return (
    <div role="note" aria-label="Limit reached" className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded bg-go px-4 py-3 text-ink">
      <p className="min-w-0 flex-[1_1_320px]">
        <strong>New runs are not recorded.</strong>{" "}
        {
          {
            server: "This server has no room for more. Recording goes on once whoever runs it has made some.",
            steps: `The ${data.limits.steps?.toLocaleString("en-US")} steps of this month are used up. Recording goes on from ${nextMonth(data.month)}.`,
            space: `The ${formatBytes(data.limits.bytes)} for runs are full. Recording goes on once ${canDelete ? "you delete" : "the owner deletes"} some.`,
          }[reached]
        }
      </p>
      <Link to={PATHS.usage} className="key">
        {reached === "space" && canDelete ? "Delete runs" : "See the usage"}
      </Link>
    </div>
  );
}
