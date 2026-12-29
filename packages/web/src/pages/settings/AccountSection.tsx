import { useState } from "react";
import { Link } from "react-router";

import type { OtherSessions, Workspace } from "../../api/account";
import { useAccount, useContents } from "../../api/queries";
import { Ago } from "../../components/Ago";
import { helpLinkClass } from "../../components/AuthPage";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { GitHubMark } from "../../components/GitHubMark";
import { PageHead } from "../../components/PageHead";
import { FormProblem, TextField } from "../../components/TextField";
import type { SignedInAccess } from "../../connection/access";
import { useConnection } from "../../connection/ConnectionProvider";
import { usePageTitle } from "../../lib/page-title";
import { PATHS } from "../../lib/paths";
import { useAction, useForm } from "../../lib/use-form";
import { listed } from "../../lib/words";
import { Done, inWords, Part } from "./parts";

/** The signed-in person's own account. */
export function AccountSection({ person }: { person: SignedInAccess }) {
  usePageTitle("Your account");
  const account = useAccount();
  if (person.github !== null) {
    return (
      <>
        <PageHead title="Your account">You sign in with GitHub, so there is no password here to lose.</PageHead>
        <AtGitHub login={account.data?.githubLogin ?? null} email={person.user.email} />
        <NameAndEmail person={person} nameOnly />
        <SignedInWhere others={account.data?.otherSessions} />
        <DeleteAccount person={person} />
      </>
    );
  }
  return (
    <>
      <PageHead title="Your account">It is kept on this server only.</PageHead>
      <NameAndEmail person={person} />
      <Password email={person.user.email} onChanged={() => void account.refetch()} />
      <SignedInWhere others={account.data?.otherSessions} />
    </>
  );
}

/** Who they are there. Both change here at the next sign-in after they change there. */
function AtGitHub({ login, email }: { login: string | null; email: string }) {
  return (
    <Part title="GitHub">
      <div className="flex items-center gap-3.5">
        <span className="flex size-11 shrink-0 items-center justify-center rounded bg-indigo-100 dark:bg-gray-800">
          <GitHubMark />
        </span>
        <span className="flex min-w-0 flex-col [overflow-wrap:anywhere]">
          {login !== null && <span className="font-semibold">{login}</span>}
          <span className="text-sm text-gray-600 dark:text-gray-400">{email}</span>
        </span>
      </div>
    </Part>
  );
}

function NameAndEmail({ person: { user }, nameOnly = false }: { person: SignedInAccess; nameOnly?: boolean }) {
  const { accountApi, updateUser } = useConnection();
  const [name, setName] = useState(user.name);
  const [email, setEmail] = useState(user.email);
  const [saved, setSaved] = useState(false);
  const change = (set: (value: string) => void) => (value: string) => {
    set(value);
    setSaved(false);
  };
  const form = useForm(["name", "email"], async () => {
    setSaved(false);
    const updated = await accountApi.updateAccount(nameOnly ? { name } : { name, email });
    // As the server stored them: without spaces around, the email in small letters.
    setName(updated.name);
    setEmail(updated.email);
    updateUser(updated);
    setSaved(true);
  });
  return (
    <Part title={nameOnly ? "Name" : "Name and email"}>
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <TextField
          label={nameOnly ? "Name others see" : "Name"}
          name="name"
          value={name}
          onChange={change(setName)}
          autoComplete="name"
          problem={form.fieldProblems.name}
        />
        {!nameOnly && (
          <TextField
            label="Email"
            name="email"
            type="email"
            value={email}
            onChange={change(setEmail)}
            autoComplete="username"
            hint="You sign in with it. This server sends no email."
            problem={form.fieldProblems.email}
          />
        )}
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

function Password({ email, onChanged }: { email: string; onChanged(): void }) {
  const { accountApi } = useConnection();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [changed, setChanged] = useState(false);
  const form = useForm(["currentPassword", "newPassword"], async () => {
    setChanged(false);
    await accountApi.changePassword({ currentPassword, newPassword });
    setCurrentPassword("");
    setNewPassword("");
    setChanged(true);
    onChanged();
  });
  return (
    <Part title="Password">
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        {/* So a password manager saves the new password with the right account. */}
        <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
        <TextField
          label="Current password"
          name="currentPassword"
          type="password"
          value={currentPassword}
          onChange={setCurrentPassword}
          autoComplete="current-password"
          problem={form.fieldProblems.currentPassword}
        />
        <TextField
          label="New password"
          name="newPassword"
          type="password"
          value={newPassword}
          onChange={setNewPassword}
          autoComplete="new-password"
          hint="At least 12 characters."
          problem={form.fieldProblems.newPassword}
        />
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" aria-disabled={form.busy} className="key">
            {form.busy ? "Changing…" : "Change password"}
          </button>
          <Done>{changed ? "Changed. Your other browsers are signed out." : ""}</Done>
        </div>
      </form>
    </Part>
  );
}

function SignedInWhere({ others }: { others: OtherSessions | undefined }) {
  const { signOut } = useConnection();
  const action = useAction();
  return (
    <Part title="Where you’re signed in">
      <p className="text-gray-600 dark:text-gray-400">
        This browser
        {others !== undefined && others.count > 0 && (
          <>
            , and {others.count === 1 ? "one other" : `${others.count} others`}
            {others.lastUsedAt !== null && (
              <>
                , last used <Ago time={others.lastUsedAt} />
              </>
            )}
          </>
        )}
        . Each stays signed in for 30 days.
      </p>
      <FormProblem>{action.problem}</FormProblem>
      <div>
        <button type="button" aria-disabled={action.busy} onClick={() => action.run(() => signOut({ everywhere: true }))} className="key">
          Sign out everywhere
        </button>
      </div>
    </Part>
  );
}

function DeleteAccount({ person: { workspaces } }: { person: SignedInAccess }) {
  const [asking, setAsking] = useState(false);
  const own = workspaces.filter(({ role }) => role === "owner");
  const names = listed(own.map(({ name }) => name));
  const one = own.length === 1;
  const goes = own.length === 0 ? [] : [`${names} ${one ? "is" : "are"} deleted with it, for everyone in ${one ? "it" : "them"}.`];
  const stays = own.length === workspaces.length ? [] : ["Runs in workspaces of others stay with them."];
  return (
    <Part title="Delete your account">
      <p className="text-gray-600 [overflow-wrap:anywhere] dark:text-gray-400">{[...goes, ...stays].join(" ")}</p>
      {own.length > 0 && (
        <p className="text-gray-600 dark:text-gray-400">
          To keep the runs, download them first, under{" "}
          <Link to={PATHS.usage} className={helpLinkClass}>
            Usage
          </Link>
          .
        </p>
      )}
      <div>
        <button type="button" onClick={() => setAsking(true)} className="key">
          Delete your account
        </button>
      </div>
      {asking && <DeleteAccountDialog own={own} names={names} onClose={() => setAsking(false)} />}
    </Part>
  );
}

function DeleteAccountDialog({ own, names, onClose }: { own: Workspace[]; names: string; onClose(): void }) {
  const { deleteAccount } = useConnection();
  const { data } = useContents(own.map(({ id }) => id));
  return (
    <ConfirmDialog title="Delete your account?" confirm="Delete my account" keep="Keep it" onClose={onClose} onConfirm={deleteAccount}>
      {own.length === 0 ? "It is deleted now." : `It is deleted now, with ${names}: ${inWords(data)}. Agents that use the keys stop recording.`}{" "}
      You can’t undo this.
    </ConfirmDialog>
  );
}
