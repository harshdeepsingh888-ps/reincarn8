import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";

import { AuthPage } from "../../components/AuthPage";
import { CodePanel } from "../../components/CodePanel";
import { PATHS } from "../../lib/paths";

function Way({ who, children }: { who: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-t border-gray-200 pt-[18px] dark:border-gray-700">
      <h2 className="text-[21px]">{who}</h2>
      {children}
    </section>
  );
}

/** Only what a shell reads as one word, so the command does what it says: the email came from a form. */
const PLAIN_EMAIL = /^[\w.+-]+@[\w.-]+$/;

/** The server sends no email, so a link from someone who can make one is the way back in. */
export function ForgotPage() {
  const typed = (useLocation().state as { email?: unknown } | null)?.email;
  const email = typeof typed === "string" && PLAIN_EMAIL.test(typed) ? typed : "you@example.com";
  return (
    <AuthPage
      title="Forgot your password?"
      lead="This server sends no email, so the way back in is a link."
      tape={{
        lines: ["Lost the password?", "your runs are safe:", "nothing is recorded over"],
        print: [window.location.host, ""],
      }}
    >
      <Way who="Someone invited you">
        <p className="text-gray-600 dark:text-gray-400">
          Ask the owner for a reset link. They make one in Settings, under People.
        </p>
      </Way>
      <Way who="You own this server">
        <p className="text-gray-600 dark:text-gray-400">
          Type this where the server runs. It prints a link that works once, for an hour.
        </p>
        <CodePanel
          title="Terminal"
          text={`docker compose exec server npm run users:reset -- --email ${email}`}
          copy="Copy"
          copyLabel="Copy the command"
        />
      </Way>
      <div>
        <Link to={PATHS.signIn} className="key">
          ← Sign in
        </Link>
      </div>
    </AuthPage>
  );
}
