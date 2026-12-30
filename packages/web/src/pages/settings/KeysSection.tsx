import { useState } from "react";
import { Link } from "react-router";

import type { ListedKey, Project } from "../../api/account";
import { useKeys } from "../../api/queries";
import { Ago } from "../../components/Ago";
import { helpLinkClass } from "../../components/AuthPage";
import { CodePanel } from "../../components/CodePanel";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { ErrorState } from "../../components/ErrorState";
import { PageHead } from "../../components/PageHead";
import { FormProblem, TextField } from "../../components/TextField";
import type { SignedInAccess } from "../../connection/access";
import { useConnection } from "../../connection/ConnectionProvider";
import { cliBaseUrl } from "../../lib/make-test";
import { usePageTitle } from "../../lib/page-title";
import { PATHS } from "../../lib/paths";
import { useForm } from "../../lib/use-form";
import { cell, fromMd, headCell, Loading, RowGone, SettingsTable } from "./parts";

type Open = { dialog: "make" } | { dialog: "made"; name: string; key: string } | { dialog: "revoke"; key: ListedKey } | null;

const nameOf = (key: ListedKey) => key.name ?? `${key.prefix}…`;

/** The API keys of the project the viewer shows. */
export function KeysSection({ person: { project } }: { person: SignedInAccess }) {
  usePageTitle("API keys");
  return <ProjectKeys key={project.id} project={project} />;
}

function ProjectKeys({ project }: { project: Project }) {
  const { revokeKey } = useConnection();
  const keys = useKeys(project.id);
  const [open, setOpen] = useState<Open>(null);
  const [gone, setGone] = useState<string | null>(null);
  /** Null when the SDKs look there by themselves. */
  const server = cliBaseUrl(window.location.origin);
  const show = (next: Open) => {
    setGone(null);
    setOpen(next);
  };

  return (
    <>
      <PageHead
        title="API keys"
        action={
          <button type="button" onClick={() => show({ dialog: "make" })} className="key go">
            Make a key
          </button>
        }
      >
        Agents send their runs with a key. Give each place its own, so you can revoke one without stopping the rest. These
        record into the project <b className="[overflow-wrap:anywhere]">{project.name}</b>.{" "}
        <Link to={PATHS.start} className={helpLinkClass}>
          Set up an agent
        </Link>
      </PageHead>
      {gone !== null && <RowGone>{gone}</RowGone>}
      {keys.data !== undefined ? (
        keys.data.length === 0 ? (
          <p className="py-8 text-gray-600 dark:text-gray-400">This project has no key that works, so no agent can record into it.</p>
        ) : (
          <SettingsTable
            caption={`API keys of the project ${project.name}, newest first`}
            head={
              <>
                <th scope="col" className={headCell}>Name</th>
                <th scope="col" className={`${headCell} ${fromMd}`}>Starts with</th>
                <th scope="col" className={`${headCell} ${fromMd}`}>Made by</th>
                <th scope="col" className={`${headCell} ${fromMd}`}>Last used</th>
                <th scope="col" className="w-px">
                  <span className="sr-only">Revoke</span>
                </th>
              </>
            }
          >
            {keys.data.map((key) => (
              <KeyRow key={key.id} listed={key} onRevoke={() => show({ dialog: "revoke", key })} />
            ))}
          </SettingsTable>
        )
      ) : keys.isError ? (
        <ErrorState title="Could not load the keys" error={keys.error} what="Keys" onRetry={() => void keys.refetch()} />
      ) : (
        <Loading />
      )}
      {open?.dialog === "make" && (
        <MakeKeyDialog
          projectId={project.id}
          projectName={project.name}
          onClose={() => setOpen(null)}
          onMade={(name, key) => {
            setOpen({ dialog: "made", name, key });
            void keys.refetch();
          }}
        />
      )}
      {open?.dialog === "made" && (
        <Dialog title="Copy your key now" onClose={() => setOpen(null)} keepOpen>
          <div className="flex flex-col gap-4">
            <p className="text-gray-600 dark:text-gray-400">
              This is the only time you can. The server keeps a fingerprint of it, not the key.
            </p>
            <CodePanel title={open.name} text={open.key} copy="Copy" copyLabel="Copy the key" secret={open.key} />
            {server !== null && (
              <p className="text-gray-600 dark:text-gray-400">
                The agent needs this server’s address too: <code>REINCARN8_API_KEY</code> is the key, and{" "}
                <code>REINCARN8_BASE_URL</code> is <code className="[overflow-wrap:anywhere]">{server}</code>.
              </p>
            )}
            <div>
              <button type="button" onClick={() => setOpen(null)} className="key go">
                Done
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {open?.dialog === "revoke" && (
        <ConfirmDialog
          title={`Revoke ${nameOf(open.key)}?`}
          confirm="Revoke the key"
          keep="Keep it"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            try {
              await revokeKey(open.key);
              setOpen(null);
              setGone(`${nameOf(open.key)} is revoked.`);
            } finally {
              // A key that is gone already is why it can fail.
              void keys.refetch();
            }
          }}
        >
          Agents that use this key stop recording at once. Their old runs stay. You can’t undo this.
        </ConfirmDialog>
      )}
    </>
  );
}

function KeyRow({ listed, onRevoke }: { listed: ListedKey; onRevoke(): void }) {
  const maker = listed.madeBy ?? "This server";
  const prefix = <code className="text-[13px] whitespace-nowrap">{listed.prefix}…</code>;
  return (
    <tr>
      <th scope="row" className={`${cell} font-semibold [overflow-wrap:anywhere]`}>
        {listed.name ?? <span className="text-gray-600 italic dark:text-gray-400">No name</span>}
        <div className="mt-0.5 flex flex-col text-sm font-normal text-gray-600 md:hidden dark:text-gray-400">
          {prefix}
          <span>
            {maker}, {listed.lastUsedAt === null ? "never used" : <>used <Ago time={listed.lastUsedAt} /></>}
          </span>
        </div>
      </th>
      <td className={`${cell} ${fromMd}`}>{prefix}</td>
      <td className={`${cell} ${fromMd} [overflow-wrap:anywhere]`}>{maker}</td>
      <td className={`${cell} ${fromMd} whitespace-nowrap`}>{listed.lastUsedAt === null ? "Never" : <Ago time={listed.lastUsedAt} />}</td>
      <td className="py-3 text-right">
        {listed.canRevoke && (
          <button type="button" onClick={onRevoke} aria-label={`Revoke ${nameOf(listed)}`} className="key">
            Revoke
          </button>
        )}
      </td>
    </tr>
  );
}

interface MakeKeyDialogProps {
  projectId: string;
  projectName: string;
  onClose(): void;
  onMade(name: string, key: string): void;
}

function MakeKeyDialog({ projectId, projectName, onClose, onMade }: MakeKeyDialogProps) {
  const { accountApi } = useConnection();
  const [name, setName] = useState("");
  const form = useForm(["name"], async () => onMade(name.trim(), await accountApi.makeKey(projectId, name)));
  return (
    <Dialog title="Make a key" onClose={onClose}>
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <TextField
          label="Where will you use it?"
          name="name"
          value={name}
          onChange={setName}
          autoComplete="off"
          hint="A name for the list, such as laptop or github-ci."
          problem={form.fieldProblems.name}
          first
        />
        <p className="text-[15px] text-gray-600 dark:text-gray-400">
          It records into the project <b className="[overflow-wrap:anywhere]">{projectName}</b>.
        </p>
        <div className="flex flex-wrap gap-3">
          <button type="submit" aria-disabled={form.busy} className="key go">
            {form.busy ? "Making…" : "Make the key"}
          </button>
          <button type="button" onClick={onClose} className="key">
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}
