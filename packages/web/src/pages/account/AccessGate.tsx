import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router";

import { useAccess, useConnection } from "../../connection/ConnectionProvider";
import { AuthPage } from "../../components/AuthPage";
import { PATHS } from "../../lib/paths";
import { usePageTitle } from "../../lib/page-title";

/** While the server is asked who is signed in: almost always too short to read. */
export function Opening() {
  usePageTitle("Opening");
  return (
    <p role="status" className="px-4 py-16 text-center text-sm text-gray-600 dark:text-gray-400">
      Opening…
    </p>
  );
}

export function AccessFailed({ message }: { message: string }) {
  const { retryAccess } = useConnection();
  return (
    <AuthPage
      title="The server didn’t answer"
      lead={message}
      tape={{
        lines: ["Paused", "your runs are kept", "on the server"],
        print: [window.location.host, ""],
      }}
    >
      <div>
        <button type="button" onClick={retryAccess} className="key go big">
          Try again
        </button>
      </div>
    </AuthPage>
  );
}

/**
 * Sends a visitor without a way to read runs to where they get one:
 * the owner's account if this server has none yet, else signing in; and to
 * Connect, for a key that stopped working or a server without accounts.
 */
export function WayIn() {
  const { notice } = useConnection();
  const access = useAccess();
  const location = useLocation();
  const go = (to: string) => <Navigate to={to} replace state={{ from: `${location.pathname}${location.search}` }} />;

  if (notice?.about === "key") {
    return go(PATHS.connect);
  }
  switch (access.state) {
    case "failed":
      return <AccessFailed message={access.message} />;
    case "keys-only":
      return go(PATHS.connect);
    case "signed-out":
      return go(access.setupNeeded ? PATHS.createAccount : PATHS.signIn);
    default:
      return <Opening />;
  }
}

/** The pages about passwords, on a server that has any. */
export function PasswordOnly({ children }: { children: ReactNode }) {
  const access = useAccess();
  return "github" in access && access.github !== null ? <Navigate to={PATHS.signIn} replace /> : children;
}

interface SignedOutOnlyProps {
  /** Whether this page is for a server nobody has an account on. */
  setup: boolean;
  /** Where someone who is signed in goes. */
  signedInTo: string;
  children: ReactNode;
}

/** The page that makes the owner's account and the one that signs in: each only while it is the right one. */
export function SignedOutOnly({ setup, signedInTo, children }: SignedOutOnlyProps) {
  const access = useAccess();
  const { state } = useLocation();
  switch (access.state) {
    case "checking":
      return <Opening />;
    case "failed":
      return <AccessFailed message={access.message} />;
    case "keys-only":
      return <Navigate to={PATHS.connect} replace state={state} />;
    case "signed-in":
      return <Navigate to={signedInTo} replace />;
    case "signed-out":
      return access.setupNeeded === setup ? children : <Navigate to={setup ? PATHS.signIn : PATHS.createAccount} replace state={state} />;
  }
}
