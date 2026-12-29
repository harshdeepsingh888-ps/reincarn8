import { useEffect, useRef, useState } from "react";

import { useLinkOf, useSetLinkOf } from "../api/queries";
import { useConnection, useSignedIn } from "../connection/ConnectionProvider";
import { sharedRunUrl } from "../lib/shared-run";
import { useAction } from "../lib/use-form";
import { Ago } from "./Ago";
import { CodePanel } from "./CodePanel";
import { Dialog } from "./Dialog";
import { ErrorState } from "./ErrorState";
import { OnlyHere } from "./OnlyHere";
import { FormProblem } from "./TextField";

/** On a run's page, for everyone in its workspace: a link that shows it to someone without an account. */
export function ShareRun({ traceId }: { traceId: string }) {
  const person = useSignedIn();
  const [open, setOpen] = useState(false);
  if (person === null) {
    return null;
  }
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="key">
        Share
      </button>
      {open && <ShareDialog projectId={person.project.id} traceId={traceId} onClose={() => setOpen(false)} />}
    </>
  );
}

function ShareDialog({ projectId, traceId, onClose }: { projectId: string; traceId: string; onClose(): void }) {
  const { accountApi } = useConnection();
  const link = useLinkOf(projectId, traceId);
  const setLink = useSetLinkOf(projectId, traceId);
  const action = useAction();
  /** What a button here did. The button went with it, so what is said now takes its focus, and is read out. */
  const [did, setDid] = useState<"shared" | "stopped" | null>(null);
  const saidRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (did !== null) {
      saidRef.current?.focus();
    }
  }, [did]);
  const said = "text-gray-600 outline-none dark:text-gray-400";

  return (
    <Dialog title="Share this run" onClose={onClose}>
      {link.data === undefined ? (
        link.isError ? (
          <ErrorState title="Could not load the link" error={link.error} what="This run" onRetry={() => void link.refetch()} />
        ) : (
          <p role="status" className={said}>
            Loading…
          </p>
        )
      ) : (
        <div className="flex flex-col gap-4">
          <FormProblem>{action.problem}</FormProblem>
          {link.data === null ? (
            <>
              <p ref={saidRef} tabIndex={-1} className={said}>
                {did === "stopped" && <b className="text-ink dark:text-paper">The link has stopped working. </b>}
                Anyone with {did === "stopped" ? "a new link" : "the link"} can read this run, without an account: every prompt,
                answer, tool call and error in it. Check first that it holds no secrets.
              </p>
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  aria-disabled={action.busy}
                  onClick={() =>
                    action.run(async () => {
                      setLink(await accountApi.share(projectId, traceId));
                      setDid("shared");
                    })
                  }
                  className="key go"
                >
                  {action.busy ? "Making…" : did === "stopped" ? "Make a new link" : "Make a link"}
                </button>
                <button type="button" onClick={onClose} className="key">
                  {did === "stopped" ? "Done" : "Cancel"}
                </button>
              </div>
            </>
          ) : (
            <>
              <p ref={saidRef} tabIndex={-1} className={said}>
                Anyone with this link can read the run, without an account. {link.data.sharedBy ?? "Someone who left"} shared it{" "}
                <Ago time={link.data.sharedAt} />. It works until someone here stops it, or the run is deleted.
              </p>
              <CodePanel title="Link" text={sharedRunUrl(link.data.token)} copy="Copy" copyLabel="Copy the link" />
              <OnlyHere />
              <div className="flex flex-wrap gap-3">
                <button type="button" onClick={onClose} className="key go">
                  Done
                </button>
                <button
                  type="button"
                  aria-disabled={action.busy}
                  onClick={() =>
                    action.run(async () => {
                      await accountApi.stopSharing(projectId, traceId);
                      setLink(null);
                      setDid("stopped");
                    })
                  }
                  className="key"
                >
                  {action.busy ? "Stopping…" : "Stop sharing"}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}
