import { useCallback, useState } from "react";
import { Link, Navigate, useLocation } from "react-router";

import { AuthPage } from "../../components/AuthPage";
import { FormProblem, TextField } from "../../components/TextField";
import { useConnection } from "../../connection/ConnectionProvider";
import { LIST_PATH } from "../../lib/list-path";
import { PATHS } from "../../lib/paths";
import { useForm } from "../../lib/use-form";
import { Opening } from "./AccessGate";
import { LinkFailed } from "./LinkFailed";
import { useLink } from "./use-link";

/** A new password, from the link the owner or `users:reset` made: /reset#<token>. */
export function ResetPage() {
  // Another link pasted over this one changes only the fragment: it starts afresh.
  const token = useLocation().hash.slice(1);
  return <ResetLink key={token} token={token} />;
}

function ResetLink({ token }: { token: string }) {
  const { accountApi } = useConnection();
  const [saved, setSaved] = useState(false);
  const [link, retry] = useLink(
    token,
    useCallback(async (value: string) => ((await accountApi.resetWorks(value)) ? true : null), [accountApi]),
  );

  if (saved) {
    return <Navigate to={LIST_PATH} replace />;
  }
  switch (link.state) {
    case "failed":
      return <LinkFailed message={link.message} onRetry={retry} />;
    case "ended":
      return (
        <AuthPage
          title="This link has ended"
          lead="A reset link works once, for an hour. Get a new one the way you got this one."
          tape={{
            lines: ["End of the tape", "your runs are safe:", "nothing is recorded over"],
            print: [window.location.host, ""],
          }}
        >
          <div className="flex flex-wrap gap-3">
            <Link to={PATHS.forgot} className="key go">
              How to get one
            </Link>
            <Link to={PATHS.signIn} className="key">
              ← Sign in
            </Link>
          </div>
        </AuthPage>
      );
    case "works":
      return <ResetForm token={token} onSave={() => setSaved(true)} />;
    default:
      return <Opening />;
  }
}

function ResetForm({ token, onSave }: { token: string; onSave(): void }) {
  const { accountApi, enter } = useConnection();
  const [password, setPassword] = useState("");
  const form = useForm(["password"], async () => {
    const user = await accountApi.reset({ token, password });
    await enter(user);
    onSave();
  });
  return (
    <AuthPage
      title="Choose a new password"
      lead="It signs you in here, and signs you out everywhere else."
      tape={{
        lines: ["Welcome back", "your runs are where", "you left them"],
        print: [window.location.host, ""],
      }}
    >
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <TextField
          label="New password"
          name="password"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          hint="At least 12 characters."
          problem={form.fieldProblems.password}
          first
        />
        <button type="submit" aria-disabled={form.busy} className="key go big sm:self-start">
          {form.busy ? "Saving…" : "Save and sign in"}
        </button>
      </form>
    </AuthPage>
  );
}
