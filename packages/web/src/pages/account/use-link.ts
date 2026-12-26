import { useCallback, useEffect, useState } from "react";

import { AccountError } from "../../api/account";

/** What the server says of a one-time link, before its form is shown. */
export type LinkState<T> =
  | { state: "checking" }
  | { state: "works"; answer: T }
  | { state: "ended" }
  | { state: "failed"; message: string };

/** Asks the server about the link this page was opened with. `check` answers null for one that has ended. */
export function useLink<T>(token: string, check: (token: string) => Promise<T | null>): [LinkState<T>, retry: () => void] {
  const [link, setLink] = useState<LinkState<T>>({ state: "checking" });
  const { state } = link;

  useEffect(() => {
    if (state !== "checking") {
      return;
    }
    if (token === "") {
      setLink({ state: "ended" });
      return;
    }
    let current = true;
    const answered = (next: LinkState<T>) => {
      if (current) {
        setLink(next);
      }
    };
    check(token).then(
      (answer) => answered(answer === null ? { state: "ended" } : { state: "works", answer }),
      (error: unknown) =>
        answered({ state: "failed", message: error instanceof AccountError ? error.message : "Something went wrong." }),
    );
    return () => {
      current = false;
    };
  }, [state, token, check]);

  return [link, useCallback(() => setLink({ state: "checking" }), [])];
}
