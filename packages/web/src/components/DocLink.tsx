import { docUrl } from "../lib/repo";

/**
 * "docs/REPLAY.md", as a link to that page on GitHub. It opens in a new tab,
 * since most of these are in a dialog that leaving the page would close.
 */
export function DocLink({ file, section }: { file: string; section?: string }) {
  return (
    <a href={docUrl(file, section)} target="_blank" rel="noreferrer" className="underline">
      docs/{file}
    </a>
  );
}
