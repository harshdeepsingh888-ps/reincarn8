import { useCallback, useState } from "react";

import { browserStorage } from "../connection/storage";

/** Where the setting is kept, in localStorage. */
export const HIDE_WORDING_KEY = "reincarn8.diff.hideWording";

/** "Hide wording-only changes": on unless turned off, and remembered. */
export function useHideWording(): [boolean, (hide: boolean) => void] {
  const [hide, setHide] = useState(() => browserStorage()?.getItem(HIDE_WORDING_KEY) !== "false");
  const update = useCallback((next: boolean) => {
    setHide(next);
    try {
      browserStorage()?.setItem(HIDE_WORDING_KEY, String(next));
    } catch {
      // Storage full or blocked: the setting lasts for this page only.
    }
  }, []);
  return [hide, update];
}
