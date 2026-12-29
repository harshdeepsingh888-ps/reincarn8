import { useState } from "react";
import { useNavigate } from "react-router";

import { useForgetRuns } from "../api/queries";
import { useConnection, useSignedIn } from "../connection/ConnectionProvider";
import { LIST_PATH } from "../lib/list-path";
import { ConfirmDialog } from "./ConfirmDialog";

/** On a run's page, for the owner of its workspace. */
export function DeleteRun({ traceId }: { traceId: string }) {
  const person = useSignedIn();
  const { accountApi } = useConnection();
  const forgetRuns = useForgetRuns();
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  if (person?.workspace.role !== "owner") {
    return null;
  }
  return (
    <>
      <button type="button" onClick={() => setAsking(true)} className="key">
        Delete
      </button>
      {asking && (
        <ConfirmDialog
          title="Delete this run?"
          confirm="Delete the run"
          keep="Keep it"
          onClose={() => setAsking(false)}
          onConfirm={async () => {
            await accountApi.deleteRun(person.project.id, traceId);
            forgetRuns();
            void navigate(LIST_PATH, { replace: true });
          }}
        >
          It goes for everyone here, with every step, and links to it stop working. Its replays stay. You can’t undo this.
        </ConfirmDialog>
      )}
    </>
  );
}
