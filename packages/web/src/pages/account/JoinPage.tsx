import { useCallback, useState } from "react";
import { Link, Navigate, useLocation } from "react-router";

import { AuthPage } from "../../components/AuthPage";
import { FormProblem, TextField } from "../../components/TextField";
import { useAccess, useConnection } from "../../connection/ConnectionProvider";
import { labelName } from "../../lib/label-name";
import { LIST_PATH } from "../../lib/list-path";
import { PATHS } from "../../lib/paths";
import { useForm } from "../../lib/use-form";
import { AccessFailed, Opening } from "./AccessGate";
import { LinkFailed } from "./LinkFailed";
import { useLink } from "./use-link";

/** An invite, opened from its link: /join#<token>. It makes one member's account. */
export function JoinPage() {
  // Another link pasted over this one changes only the fragment: it starts afresh.
  const token = useLocation().hash.slice(1);
  return <Invite key={token} token={token} />;
}

function Invite({ token }: { token: string }) {
  const { accountApi } = useConnection();
  const access = useAccess();
  const [joined, setJoined] = useState(false);
  const [link, retry] = useLink(token, useCallback((value: string) => accountApi.invitedBy(value), [accountApi]));

  if (access.state === "signed-in") {
    return joined ? <Navigate to={LIST_PATH} replace /> : <InviteForSomeoneElse name={access.user.name} />;
  }
  if (access.state === "failed") {
    return <AccessFailed message={access.message} />;
  }
  switch (link.state) {
    case "failed":
      return <LinkFailed message={link.message} onRetry={retry} />;
    case "ended":
      return (
        <AuthPage
          title="This invite has ended"
          lead="It was used already, cancelled, or is more than 7 days old. Ask whoever sent it for a new one."
          tape={{
            lines: ["End of the tape", "this invite works", "once, for 7 days"],
            print: [window.location.host, ""],
          }}
        >
          <div>
            <Link to={PATHS.signIn} className="key">
              ← Sign in
            </Link>
          </div>
        </AuthPage>
      );
    case "works":
      return access.state === "checking" ? <Opening /> : <JoinForm token={token} host={link.answer} onJoin={() => setJoined(true)} />;
    default:
      return <Opening />;
  }
}

function JoinForm({ token, host, onJoin }: { token: string; host: string; onJoin(): void }) {
  const { accountApi, enter } = useConnection();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const form = useForm(["name", "email", "password"], async () => {
    const user = await accountApi.join({ token, name, email, password });
    onJoin();
    await enter(user);
  });

  const owner = labelName(host);
  const you = labelName(name);
  return (
    <AuthPage
      title={`${owner} invited you`}
      lead={`Make an account to see the runs on ${owner}’s server. This link works once.`}
      tape={{
        lines: [`${owner}’s runs`, `${you === "" ? "You" : you} can now watch, replay`, "and turn them into tests"],
        print: [window.location.host, ""],
      }}
    >
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <TextField label="Your name" name="name" value={name} onChange={setName} autoComplete="name" problem={form.fieldProblems.name} first />
        <TextField
          label="Email"
          name="email"
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="username"
          hint="You sign in with it. This server sends no email."
          problem={form.fieldProblems.email}
        />
        <TextField
          label="Password"
          name="password"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          hint="At least 12 characters."
          problem={form.fieldProblems.password}
        />
        <button type="submit" aria-disabled={form.busy} className="key go big sm:self-start">
          {form.busy ? "Joining…" : "Join"}
        </button>
      </form>
    </AuthPage>
  );
}

/** Most likely the owner, looking at the link they just made. */
function InviteForSomeoneElse({ name }: { name: string }) {
  const { signOut } = useConnection();
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <AuthPage
      title="This is an invite"
      lead={`You’re signed in as ${name}, so you don’t need it. Send the link to the person it is for.`}
      tape={{
        lines: ["For someone else", "one invite makes", "one account"],
        print: [window.location.host, ""],
      }}
    >
      <FormProblem>{problem}</FormProblem>
      <div className="flex flex-wrap gap-3">
        <Link to={LIST_PATH} className="key go">
          Go to your runs
        </Link>
        <button
          type="button"
          className="key"
          onClick={() => void signOut().catch(() => setProblem("Could not sign you out. Try again."))}
        >
          Sign out and use it here
        </button>
      </div>
    </AuthPage>
  );
}
