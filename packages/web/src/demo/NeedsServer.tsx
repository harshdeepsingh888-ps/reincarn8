import { NEEDS_SERVER, OWN_SERVER, SETUP_URL } from "./demo-links";

const [BEFORE, AFTER] = NEEDS_SERVER.split(OWN_SERVER);

/** NEEDS_SERVER, with the server linked to the setup page that gets you one. In a new tab: the dialog it is in stays open. */
export function NeedsServer() {
  return (
    <>
      {BEFORE}
      <a href={SETUP_URL} target="_blank" rel="noreferrer" className="font-semibold underline">
        {OWN_SERVER}
      </a>
      {AFTER}
    </>
  );
}
