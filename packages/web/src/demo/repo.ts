import { docAddress, docPage } from "./docs-list";

export { DOCS_REF, REPO_URL } from "../lib/repo";

/** The demo's docUrl (swapped in for lib/repo.ts): the same page of docs/, on this site. */
export function docUrl(file: string, section?: string): string {
  const page = docPage(`docs/${file}`);
  if (page === undefined) {
    throw new Error(`docs/${file} is not a page of the site: add it to docs-list.ts`);
  }
  return docAddress(import.meta.env.BASE_URL, page, section);
}
