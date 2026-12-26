import { useState, type ReactNode } from "react";

import type { OtherSessions } from "../../api/account";
import { useOtherSessions } from "../../api/queries";
import { FormProblem, TextField } from "../../components/TextField";
import type { SignedInAccess } from "../../connection/access";
import { useConnection } from "../../connection/ConnectionProvider";
import { usePageTitle } from "../../lib/page-title";
import { useAction, useForm } from "../../lib/use-form";
import { Ago, SectionHead } from "./parts";

/** The signed-in person's own account. */
export function AccountSection({ person }: { person: SignedInAccess }) {
  usePageTitle("Your account");
  const sessions = useOtherSessions();
  return (
    <>
      <SectionHead title="Your account">It is kept on this server only.</SectionHead>
      <NameAndEmail person={person} />
      <Password email={person.user.email} onChanged={() => void sessions.refetch()} />
      <SignedInWhere others={sessions.data} />
    </>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex max-w-[460px] flex-col gap-4 border-t border-gray-200 pt-5 dark:border-gray-800">
      <h2 className="text-[22px]">{title}</h2>
      {children}
    </section>
  );
}

/** Said beside the button that did it, and read out. Rendered empty before, so that screen readers notice the change. */
function Done({ children }: { children: string }) {
  return (
    <span role="status" className="text-[15px] font-semibold text-emerald-700 dark:text-emerald-400">
      {children}
    </span>
  );
}

function NameAndEmail({ person: { user } }: { person: SignedInAccess }) {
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
    const updated = await accountApi.updateAccount({ name, email });
    // As the server stored them: without spaces around, the email in small letters.
    setName(updated.name);
    setEmail(updated.email);
    updateUser(updated);
    setSaved(true);
  });
  return (
    <Part title="Name and email">
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <TextField label="Name" name="name" value={name} onChange={change(setName)} autoComplete="name" problem={form.fieldProblems.name} />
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
