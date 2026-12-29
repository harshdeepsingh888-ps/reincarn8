import { useState, type ComponentProps } from "react";
import { Link } from "react-router";

import type { GitHubServer } from "../../api/account";
import { AuthPage, helpLinkClass } from "../../components/AuthPage";
import { FormProblem, TextField } from "../../components/TextField";
import { useAccess, useConnection } from "../../connection/ConnectionProvider";
import { useDestination } from "../../lib/destination";
import { PATHS } from "../../lib/paths";
import { SITE_URL } from "../../lib/site";
import { useForm } from "../../lib/use-form";
import { SignedOutOnly } from "./AccessGate";
import { ComeIn } from "./ComeIn";
import { GitHubButton, Rules, Said } from "./GitHubButton";
import { KeyInstead } from "./KeyInstead";

export function SignInPage() {
  const destination = useDestination();
  const access = useAccess();
  if (access.state === "signed-in" && access.github !== null) {
    return <ComeIn person={access} />;
  }
  return (
    <SignedOutOnly setup={false} signedInTo={destination}>
      {access.state === "signed-out" && access.github !== null ? <WithGitHub server={access.github} /> : <SignInForm />}
    </SignedOutOnly>
  );
}

const smallPrint = "text-[15px] text-gray-600 dark:text-gray-400";

function WithGitHub({ server }: { server: GitHubServer }) {
  const tape = {
    lines: ["Your agent, take 2", "play from step 4,", "keep the first three"],
    print: [window.location.host, ""],
  } satisfies ComponentProps<typeof AuthPage>["tape"];
  if (server.signUp === "invited") {
    return (
      <AuthPage title="Sign in" lead="To see your agents’ runs on this server." tape={tape}>
        <GitHubButton>Continue with GitHub</GitHubButton>
        <div className={`flex flex-col gap-2 ${smallPrint}`}>
          <p>GitHub tells this server your name and email address, and nothing of your code.</p>
          <p>No account yet? Ask someone who has a workspace here for an invite link.</p>
          <KeyInstead />
        </div>
        <Rules server={server} />
      </AuthPage>
    );
  }
  return (
    <AuthPage
      title="See where your agent went wrong"
      lead="Record every step, replay from the one that broke, and keep the run as a test."
      tape={tape}
    >
      <GitHubButton>Continue with GitHub</GitHubButton>
      <p className={smallPrint}>
        The same button makes your account and signs you in. GitHub tells us your name and email address. We can’t see your code.
      </p>
      <Rules server={server} />
      <p className={`border-t border-gray-200 pt-[18px] dark:border-gray-700 ${smallPrint}`}>
        Rather keep every run on your own computer?{" "}
        <a href={`${SITE_URL}setup`} className={helpLinkClass}>
          Run it yourself
        </a>
        . It’s free and has no limits.
      </p>
    </AuthPage>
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
          <Said>{notice.text}</Said>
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
