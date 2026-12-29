import { useState } from "react";
import { Link, useNavigate } from "react-router";

import { AccountError, type Workspace } from "../../api/account";
import { useContents } from "../../api/queries";
import { helpLinkClass } from "../../components/AuthPage";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { PageHead } from "../../components/PageHead";
import { FormProblem, TextField } from "../../components/TextField";
import type { SignedInAccess } from "../../connection/access";
import { useConnection } from "../../connection/ConnectionProvider";
import { LIST_PATH } from "../../lib/list-path";
import { usePageTitle } from "../../lib/page-title";
import { PATHS } from "../../lib/paths";
import { useAction, useForm } from "../../lib/use-form";
import { Done, DownloadRuns, inWords, Part, RowGone } from "./parts";

/** The workspace the viewer shows, and the person's others, on a server that many teams share. */
export function WorkspaceSection({ person: { workspace, workspaces } }: { person: SignedInAccess }) {
  usePageTitle("Workspace settings");
  const [gone, setGone] = useState<string | null>(null);
  return (
    <>
      <PageHead title="Workspace settings">A workspace keeps its projects, keys and people apart from every other.</PageHead>
      {gone !== null && <RowGone>{gone}</RowGone>}
      {workspace.role === "owner" && <Name key={workspace.id} workspace={workspace} />}
      <Yours workspace={workspace} workspaces={workspaces} onLeft={setGone} />
      {workspace.role === "owner" && <DeleteWorkspace workspace={workspace} isOnly={workspaces.length === 1} onDeleted={setGone} />}
    </>
  );
}

function Name({ workspace }: { workspace: Workspace }) {
  const { accountApi, openWorkspace } = useConnection();
  const [name, setName] = useState(workspace.name);
  const [saved, setSaved] = useState(false);
  const form = useForm(["name"], async () => {
    setSaved(false);
    await accountApi.renameWorkspace(workspace.id, name);
    await openWorkspace(workspace.id);
    setName(name.trim());
    setSaved(true);
  });
  return (
    <Part title="Name">
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <TextField
          label="Workspace name"
          name="name"
          value={name}
          onChange={(value) => {
            setName(value);
            setSaved(false);
          }}
          autoComplete="off"
          problem={form.fieldProblems.name}
        />
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" aria-disabled={form.busy} className="key go">
            {form.busy ? "Saving…" : "Save"}
          </button>
          <Done>{saved ? "Saved." : ""}</Done>
        </div>
      </form>
    </Part>
  );
}

function Yours({ workspace, workspaces, onLeft }: { workspace: Workspace; workspaces: Workspace[]; onLeft(said: string): void }) {
  const { accountApi, openWorkspace } = useConnection();
  const navigate = useNavigate();
  const action = useAction();
  const [leaving, setLeaving] = useState<Workspace | null>(null);
  const [making, setMaking] = useState(false);

  const open = ({ id }: Workspace) =>
    action.run(async () => {
      await openWorkspace(id);
      void navigate(LIST_PATH);
    });

  return (
    <Part title="Your workspaces">
      <FormProblem>{action.problem}</FormProblem>
      <ul className="border-t-[3px] border-ink dark:border-gray-300">
        {workspaces.map((one) => (
          <li key={one.id} className="flex min-h-[62px] items-center justify-between gap-3 border-b border-gray-200 py-2 dark:border-gray-800">
            <span className="flex min-w-0 flex-col [overflow-wrap:anywhere]">
              <span className="font-semibold">{one.name}</span>
              <span className="text-sm text-gray-600 dark:text-gray-400">
                {one.role === "owner" ? "Owner" : "Member"}
                {one.id === workspace.id && ", open now"}
              </span>
            </span>
            <span className="flex shrink-0 gap-2 max-sm:flex-col">
              {one.id !== workspace.id && (
                <button type="button" onClick={() => open(one)} aria-disabled={action.busy} aria-label={`Open ${one.name}`} className="key">
                  Open
                </button>
              )}
              {one.role === "member" && workspaces.length > 1 && (
                <button type="button" onClick={() => setLeaving(one)} aria-label={`Leave ${one.name}`} className="key">
                  Leave
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>
      <div>
        <button type="button" onClick={() => setMaking(true)} className="key">
          New workspace
        </button>
      </div>
      {making && <NewWorkspaceDialog onClose={() => setMaking(false)} />}
      {leaving !== null && (
        <ConfirmDialog
          title={`Leave ${leaving.name}?`}
          confirm="Leave"
          keep="Stay"
          onClose={() => setLeaving(null)}
          onConfirm={async () => {
            await accountApi.leaveWorkspace(leaving.id);
            await openWorkspace(leaving.id === workspace.id ? undefined : workspace.id);
            setLeaving(null);
            onLeft(`You left ${leaving.name}.`);
          }}
        >
          You stop seeing its runs at once, and need a new invite to come back. Keys you made there keep working until its owner
          revokes them.
        </ConfirmDialog>
      )}
    </Part>
  );
}

function NewWorkspaceDialog({ onClose }: { onClose(): void }) {
  const { accountApi, makeKey, openWorkspace } = useConnection();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const form = useForm(["name"], async () => {
    const project = await openWorkspace(await accountApi.makeWorkspace(name));
    // Without a key the page for the first run offers to make one.
    await makeKey(project.id).catch(() => undefined);
    onClose();
    void navigate(PATHS.start);
  });
  return (
    <Dialog title="New workspace" onClose={onClose}>
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <TextField
          label="Name"
          name="name"
          value={name}
          onChange={setName}
          autoComplete="off"
          hint="For another team or client. You own it, and nobody else sees it until you invite them."
          problem={form.fieldProblems.name}
          first
        />
        <div className="flex flex-wrap gap-3">
          <button type="submit" aria-disabled={form.busy} className="key go">
            {form.busy ? "Making…" : "Make the workspace"}
          </button>
          <button type="button" onClick={onClose} className="key">
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

interface DeleteWorkspaceProps {
  workspace: Workspace;
  /** Nobody is left without one. */
  isOnly: boolean;
  onDeleted(said: string): void;
}

function DeleteWorkspace({ workspace, isOnly, onDeleted }: DeleteWorkspaceProps) {
  const [asking, setAsking] = useState(false);
  return (
    <Part title="Delete this workspace">
      {isOnly ? (
        <p className="text-gray-600 dark:text-gray-400">
          It is the only one you’re in, so it goes when you{" "}
          <Link to={PATHS.account} className={helpLinkClass}>
            delete your account
          </Link>
          . To begin afresh, make another workspace first.
        </p>
      ) : (
        <>
          <p className="text-gray-600 dark:text-gray-400">With every project, run and key in it, for everyone in it.</p>
          <div className="flex flex-wrap gap-3">
            <DownloadRuns workspace={workspace} />
            <button type="button" onClick={() => setAsking(true)} className="key">
              Delete the workspace
            </button>
          </div>
        </>
      )}
      {asking && <DeleteWorkspaceDialog workspace={workspace} onClose={() => setAsking(false)} onDeleted={onDeleted} />}
    </Part>
  );
}

/** As it is read: a keyboard has ' where a name made here has ’. */
const plain = (name: string) => name.trim().replaceAll("’", "'").toLowerCase();

function DeleteWorkspaceDialog({ workspace, onClose, onDeleted }: { workspace: Workspace; onClose(): void; onDeleted(said: string): void }) {
  const { accountApi, openWorkspace } = useConnection();
  const { data } = useContents([workspace.id]);
  const [typed, setTyped] = useState("");
  const form = useForm(["typed"], async () => {
    if (plain(typed) !== plain(workspace.name)) {
      throw new AccountError("That is another name.", null, { typed: `Type ${workspace.name} to delete it.` });
    }
    await accountApi.deleteWorkspace(workspace.id);
    onClose();
    onDeleted(`${workspace.name} is deleted.`);
    await openWorkspace();
  });
  return (
    <Dialog title={`Delete ${workspace.name}?`} onClose={onClose}>
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <p className="text-gray-600 dark:text-gray-400">
          {data === undefined ? "Every project, run and key in it is" : `Its ${inWords(data)} are`} deleted for everyone in it. Agents that use the keys stop recording. You can’t undo this.
        </p>
        <TextField
          label="Type the workspace’s name to delete it"
          name="typed"
          value={typed}
          onChange={setTyped}
          autoComplete="off"
          hint={workspace.name}
          problem={form.fieldProblems.typed}
          first
        />
        <div className="flex flex-wrap gap-3">
          <button type="submit" aria-disabled={form.busy} className="key fail">
            Delete the workspace
          </button>
          <button type="button" onClick={onClose} className="key">
            Keep it
          </button>
        </div>
      </form>
    </Dialog>
  );
}
