import { useEffect, useRef, type RefObject } from "react";
import { useLocation } from "react-router";

/**
 * After a link to another page, gives the focus to `ref`, the part of the
 * layout that holds the page. The link that had it is gone with its page, so
 * otherwise nothing has it: a screen reader says nothing, and Tab starts
 * again from the top. What still has the focus keeps it, as a link in the
 * header does. Not on the first page, where the browser starts at the top.
 */
export function useFocusAfterNavigation(ref: RefObject<HTMLElement | null>): void {
  const { pathname } = useLocation();
  const shown = useRef(pathname);

  useEffect(() => {
    if (shown.current === pathname) {
      return;
    }
    shown.current = pathname;
    const page = ref.current;
    if (page === null || (document.activeElement !== null && document.activeElement !== document.body)) {
      return;
    }
    // Focusable only while it has the focus: otherwise a click anywhere on the page would give it the focus too.
    page.tabIndex = -1;
    page.focus({ preventScroll: true });
    const onBlur = () => {
      // Another window or tab came to the front: the page still has the focus of this one.
      if (document.activeElement !== page) {
        page.removeAttribute("tabindex");
        page.removeEventListener("blur", onBlur);
      }
    };
    page.addEventListener("blur", onBlur);
  }, [pathname, ref]);
}
