import type { ReactNode } from "react";
import { useSearchParams } from "react-router";

import type { GitHubServer } from "../../api/account";
import { helpLinkClass } from "../../components/AuthPage";
import { GitHubMark } from "../../components/GitHubMark";
import { FormProblem } from "../../components/TextField";
import { useConnection } from "../../connection/ConnectionProvider";
import { keepDestination, useDestination } from "../../lib/destination";
import { goTo } from "../../lib/go-to";
import { useAction } from "../../lib/use-form";

/** Why the server sent someone back from GitHub without signing them in, by its word for it in ?problem=. */
const PROBLEMS: Readonly<Record<string, string>> = {
  expired: "That took too long, or began in another tab. Try again.",
  email: "GitHub has no verified email address of yours. Verify one there, in Settings under Emails, then try again.",
  unreachable: "GitHub didn’t answer as it should. Try again in a minute.",
  closed: "Only someone with an invite can make an account here. Open the link you were sent, or ask for one.",
  limited: "There were too many tries. Wait a minute, then try again.",
  server: "Something went wrong here, not at GitHub. Try again in a minute.",
};

/** The way in on a server that signs people in with GitHub, and why the last try did not lead there. */
export function GitHubButton({ invite, children }: { invite?: string; children: ReactNode }) {
  const { accountApi, notice } = useConnection();
  const destination = useDestination();
  const code = useSearchParams()[0].get("problem") ?? "";
  const action = useAction();
  const problem = action.problem ?? (Object.hasOwn(PROBLEMS, code) ? (PROBLEMS[code] ?? null) : null);
  const said = code === "cancelled" ? "You turned back at GitHub, so nothing has changed." : notice?.about === "session" ? notice.text : null;

  const go = () =>
    action.run(async () => {
      const url = await accountApi.gitHubUrl(invite);
      keepDestination(destination);
      goTo(url);
    });

  return (
    <>
      <FormProblem>{problem}</FormProblem>
      {problem === null && said !== null && <Said>{said}</Said>}
      <div>
        <button type="button" onClick={go} aria-disabled={action.busy} className="key go big gap-2.5 max-sm:w-full">
          <GitHubMark />
          {children}
        </button>
      </div>
    </>
  );
}

/** What a person agrees to by signing in with GitHub, on a server that has such pages. Nothing on others. */
export function Rules({ server: { termsUrl, privacyUrl } }: { server: GitHubServer }) {
  if (termsUrl === null && privacyUrl === null) {
    return null;
  }
  const page = (url: string, name: string) => (
    <a href={url} target="_blank" rel="noreferrer" className={helpLinkClass}>
      {name}
    </a>
  );
  return (
    <p className="text-sm text-gray-600 dark:text-gray-400">
      {termsUrl === null ? (
        privacyUrl !== null && <>What this server keeps about you is in its {page(privacyUrl, "privacy policy")}.</>
      ) : (
        <>
          By going on you agree to the {page(termsUrl, "terms")}
          {privacyUrl !== null && <> and the {page(privacyUrl, "privacy policy")}</>}.
        </>
      )}
    </p>
  );
}

/** Something to know that is not a problem. */
export function Said({ children }: { children: string }) {
  return (
    <p role="status" className="rounded-md bg-amber-100 px-3.5 py-2.5 text-[15px] text-amber-900 dark:bg-amber-950 dark:text-amber-100">
      {children}
    </p>
  );
}
