import { useSearchParams } from "react-router";

import { PROVIDER_NAMES, PROVIDERS, type Errand, type Provider, type SharedServer } from "../../api/account";
import { helpLinkClass } from "../../components/AuthPage";
import { ProviderMark } from "../../components/ProviderMark";
import { FormProblem } from "../../components/TextField";
import { useConnection } from "../../connection/ConnectionProvider";
import { keepDestination, useDestination } from "../../lib/destination";
import { goTo } from "../../lib/go-to";
import { useAction } from "../../lib/use-form";
import { oneOf } from "../../lib/words";

/** Why the server sent someone back from GitHub or Google with nothing done, by its word for it in ?problem=. */
const PROBLEMS: Readonly<Record<string, (at: Provider) => string>> = {
  expired: () => "That took too long, or began in another tab. Try again.",
  email: (at) =>
    at === "github"
      ? "GitHub has no verified email address of yours. Verify one there, in Settings under Emails, then try again."
      : "Google has not verified the email address of that account. Verify it there, then try again.",
  unreachable: (at) => `${PROVIDER_NAMES[at]} didn’t answer as it should. Try again in a minute.`,
  closed: () => "Only someone with an invite can make an account here. Open the link you were sent, or ask for one.",
  elsewhere: (at) => {
    const other = PROVIDER_NAMES[at === "github" ? "google" : "github"];
    return `You have an account here already, and it signs in with ${other}. Go on with ${other}. Then you can connect ${PROVIDER_NAMES[at]} too, under Your account.`;
  },
  taken: (at) => `That ${PROVIDER_NAMES[at]} account opens another account here, so it was not connected to yours.`,
  limited: () => "There were too many tries. Wait a minute, then try again.",
  server: (at) => `Something went wrong here, not at ${PROVIDER_NAMES[at]}. Try again in a minute.`,
};

/** What the address says of the way back from GitHub or Google: a problem, or something to know that is none. */
export function useWayBack(): { problem: string | null; said: string | null } {
  const [params] = useSearchParams();
  const at = PROVIDERS.find((name) => name === params.get("at"));
  const code = params.get("problem") ?? "";
  if (at === undefined) {
    return { problem: null, said: null };
  }
  return {
    problem: Object.hasOwn(PROBLEMS, code) ? (PROBLEMS[code]?.(at) ?? null) : null,
    said: code === "cancelled" ? `You turned back at ${PROVIDER_NAMES[at]}, so nothing has changed.` : null,
  };
}

interface SignInButtonsProps {
  server: SharedServer;
  /** "Continue" or "Join": with GitHub, with Google. */
  verb: string;
  errand?: Errand;
}

/** The ways in on a server that many teams share, and why the last try did not lead there. */
export function SignInButtons({ server: { signInWith }, verb, errand }: SignInButtonsProps) {
  const { accountApi, notice } = useConnection();
  const destination = useDestination();
  const back = useWayBack();
  const action = useAction();
  const problem = action.problem ?? back.problem;
  const said = back.said ?? (notice?.about === "session" ? notice.text : null);

  const go = (at: Provider) =>
    action.run(async () => {
      const url = await accountApi.signInUrl(at, errand);
      keepDestination(destination);
      goTo(url);
    });

  return (
    <>
      <FormProblem>{problem}</FormProblem>
      {problem === null && said !== null && <Said>{said}</Said>}
      <div className="flex flex-col items-start gap-3">
        {signInWith.map((at) => (
          <button key={at} type="button" onClick={() => go(at)} aria-disabled={action.busy} className={`key big gap-2.5 max-sm:w-full sm:min-w-[272px] ${at === "google" ? "white" : "go"}`}>
            <ProviderMark of={at} />
            {verb} with {PROVIDER_NAMES[at]}
          </button>
        ))}
      </div>
    </>
  );
}

/** What the server learns of someone who signs in, in a sentence or two. */
export function whatWeLearn({ signInWith }: SharedServer): string {
  const names = oneOf(signInWith.map((at) => PROVIDER_NAMES[at]));
  const not = { github: "your code", google: "your mail" };
  return `${names} tells us your name and email address. We can’t see ${oneOf(signInWith.map((at) => not[at]))}.`;
}

/** What a person agrees to by signing in, on a server that has such pages. Nothing on others. */
export function Rules({ server: { termsUrl, privacyUrl } }: { server: SharedServer }) {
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
