import { useState } from "react";
import { Link } from "react-router";

import { AuthPage, helpLinkClass } from "../../components/AuthPage";
import { FormProblem, TextField } from "../../components/TextField";
import { useConnection } from "../../connection/ConnectionProvider";
import { useDestination } from "../../lib/destination";
import { PATHS } from "../../lib/paths";
import { useForm } from "../../lib/use-form";
import { SignedOutOnly } from "./AccessGate";
import { KeyInstead } from "./KeyInstead";

export function SignInPage() {
  const destination = useDestination();
  return (
    <SignedOutOnly setup={false} signedInTo={destination}>
      <SignInForm />
    </SignedOutOnly>
  );
}

function SignInForm() {
  const { accountApi, enter, notice } = useConnection();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const form = useForm(["email", "password"], async () => enter(await accountApi.signIn({ email, password })));

  return (
    <AuthPage
      title="Sign in"
      lead="To see your agents’ runs on this server."
      tape={{
        lines: ["Welcome back", "your runs are where", "you left them"],
        print: [window.location.host, ""],
      }}
    >
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        {notice?.about === "session" && form.problem === null && (
          <p role="status" className="rounded-md bg-amber-100 px-3.5 py-2.5 text-[15px] text-amber-900 dark:bg-amber-950 dark:text-amber-100">
            {notice.text}
          </p>
        )}
        <FormProblem>{form.problem}</FormProblem>
        <TextField
          label="Email"
          name="email"
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="username"
          problem={form.fieldProblems.email}
          first
        />
        <TextField
          label="Password"
          name="password"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="current-password"
          problem={form.fieldProblems.password}
        />
        <div className="flex flex-wrap items-center gap-x-5 gap-y-4">
          <button type="submit" aria-disabled={form.busy} className="key go big max-sm:w-full">
            {form.busy ? "Signing in…" : "Sign in"}
          </button>
          <Link to={PATHS.forgot} state={{ email: email.trim() }} className={helpLinkClass}>
            Forgot your password?
          </Link>
        </div>
      </form>
      <div className="flex flex-col gap-2 text-[15px] text-gray-600 dark:text-gray-400">
        <p>No account yet? Ask the owner of this server for an invite link.</p>
        <KeyInstead />
      </div>
    </AuthPage>
  );
}
