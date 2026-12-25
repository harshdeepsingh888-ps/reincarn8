/** The repository, where the docs are. */
export const REPO_URL = "https://github.com/harshdeepsingh888-ps/reincarn8";

/** A page of docs/ on GitHub, at one of its sections when given its anchor. */
export function docUrl(file: string, section?: string): string {
  return `${REPO_URL}/blob/master/docs/${file}${section === undefined ? "" : `#${section}`}`;
}
