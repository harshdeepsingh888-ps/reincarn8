import { SITE_URL } from "../lib/site";
import { helpLinkClass } from "./AuthPage";

/** Addresses that mean the computer the browser is on, to every computer. */
const THIS_COMPUTER = /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/;

/** Under a link to send to someone, when nobody else could open it. */
export function OnlyHere() {
  const { hostname } = window.location;
  if (!THIS_COMPUTER.test(hostname)) {
    return null;
  }
  return (
    <p className="text-[15px] text-gray-600 dark:text-gray-400">
      It has the address of this page, <code>{hostname}</code>, which opens only on this computer. To let others in, see{" "}
      <a href={`${SITE_URL}docs/self-hosting`} target="_blank" rel="noreferrer" className={helpLinkClass}>
        Self-hosting
      </a>
      .
    </p>
  );
}
