import { Link, useLocation } from "react-router";

import { helpLinkClass } from "../../components/AuthPage";
import { PATHS } from "../../lib/paths";

/** The other way in, to where the visitor was going. */
export function KeyInstead() {
  const { state } = useLocation();
  return (
    <p className="text-[15px] text-gray-600 dark:text-gray-400">
      Have an API key?{" "}
      <Link to={PATHS.connect} state={state} className={helpLinkClass}>
        Open its runs without an account
      </Link>
    </p>
  );
}
