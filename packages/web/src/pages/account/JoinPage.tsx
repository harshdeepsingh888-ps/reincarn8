import { useCallback, useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router";

import type { GitHubServer, Invitation } from "../../api/account";
import { AuthPage, helpLinkClass } from "../../components/AuthPage";
import { FormProblem, TextField } from "../../components/TextField";
import { useAccess, useConnection } from "../../connection/ConnectionProvider";
import { goTo } from "../../lib/go-to";
import { labelName } from "../../lib/label-name";
import { LIST_PATH } from "../../lib/list-path";
import { PATHS } from "../../lib/paths";
import { useAction, useForm } from "../../lib/use-form";
import { AccessFailed, Opening } from "./AccessGate";
import { GitHubButton, Rules } from "./GitHubButton";
import { LinkFailed } from "./LinkFailed";
import { useLink } from "./use-link";

/** An invite, opened from its link: /join#<token>. It lets one person into a workspace. */
export function JoinPage() {
  // Another link pasted over this one changes only the fragment: it starts afresh.
  const token = useLocation().hash.slice(1);
  return <Invite key={token} token={token} />;
}

function Invite({ token }: { token: string }) {
  const { accountApi } = useConnection();
  const access = useAccess();
  const [joined, setJoined] = useState(false);
  const [link, retry] = useLink(token, useCallback((value: string) => accountApi.invitation(value), [accountApi]));

  const signedIn = access.state === "signed-in";
  if (signedIn && access.github === null) {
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
            <Link to={signedIn ? LIST_PATH : PATHS.signIn} className="key">
              {signedIn ? "Go to your runs" : "← Sign in"}
            </Link>
          </div>
        </AuthPage>
      );
    case "works":
      if (access.state === "checking") {
        return <Opening />;
      }
      return "github" in access && access.github !== null ? (
        <JoinWithGitHub token={token} invitation={link.answer} name={signedIn ? access.user.name : null} server={access.github} />
      ) : (
        <JoinForm token={token} host={link.answer.invitedBy} onJoin={() => setJoined(true)} />
      );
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

interface JoinWithGitHubProps {
  token: string;
  invitation: Invitation;
  /** Who is signed in, if someone is. */
  name: string | null;
  server: GitHubServer;
}

function JoinWithGitHub({ token, invitation: { invitedBy, workspace }, name, server }: JoinWithGitHubProps) {
  const { accountApi, openWorkspace } = useConnection();
  const navigate = useNavigate();
  const action = useAction();

  const join = () =>
    action.run(async () => {
      const workspaceId = await accountApi.acceptInvite(token);
      await openWorkspace(workspaceId);
      void navigate(`${PATHS.signIn}?joined=${workspaceId}`, { replace: true });
    });

  const useAnother = () => action.run(async () => goTo(await accountApi.gitHubUrl(token)));

  return (
    <AuthPage
      title={`${labelName(invitedBy)} invited you`}
      lead={
        <>
          Join <span className="[overflow-wrap:anywhere]">{workspace}</span> to see, replay and compare its runs.
          {name !== null && " Your own workspaces stay as they are."}
        </>
      }
      tape={{
        lines: [`${labelName(invitedBy)}’s runs`, `${name === null ? "You" : labelName(name)} can now watch, replay`, "and turn them into tests"],
        print: [window.location.host, ""],
      }}
    >
      {name === null ? (
        <>
          <GitHubButton invite={token}>Join with GitHub</GitHubButton>
          <p className="text-[15px] text-gray-600 dark:text-gray-400">
            GitHub tells us your name and email address. We can’t see your code. This link works once.
          </p>
          <Rules server={server} />
        </>
      ) : (
        <>
          <FormProblem>{action.problem}</FormProblem>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-4">
            <button type="button" onClick={join} aria-disabled={action.busy} className="key go big max-sm:w-full">
              {action.busy ? "One moment…" : `Join as ${name}`}
            </button>
            <button type="button" onClick={useAnother} aria-disabled={action.busy} className={helpLinkClass}>
              Use another account
            </button>
          </div>
          <p className="text-[15px] text-gray-600 dark:text-gray-400">This link works once.</p>
        </>
      )}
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
