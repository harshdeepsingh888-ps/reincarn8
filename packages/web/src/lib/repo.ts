/** The repository, where the docs are. */
export const REPO_URL = "https://github.com/harshdeepsingh888-ps/reincarn8";

/**
 * The git ref the docs links point at: the release's tag, so a viewer from this release opens the docs that
 * describe it, not whatever master says later. Change it with each release.
 */
export const DOCS_REF = "v0.3.0";

/** A page of docs/ on GitHub, at one of its sections when given its anchor. */
export function docUrl(file: string, section?: string): string {
  return `${REPO_URL}/blob/${DOCS_REF}/docs/${file}${section === undefined ? "" : `#${section}`}`;
}
