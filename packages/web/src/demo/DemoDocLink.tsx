import { docPage } from "./docs-list";
import { docUrl } from "./repo";

/** The demo's DocLink: the page's name, to the page on this site. A new tab, as in the viewer: most are in a dialog. */
export function DocLink({ file, section }: { file: string; section?: string }) {
  return (
    <a href={docUrl(file, section)} target="_blank" rel="noreferrer" className="underline">
      {docPage(`docs/${file}`)?.name}
    </a>
  );
}
