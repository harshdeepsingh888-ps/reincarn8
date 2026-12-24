import { useEffect, useRef, useState, type RefObject } from "react";

/**
 * The trace and diff pages put the selected row's details beside the tree
 * from Tailwind's `lg` (64rem) on, and below it on anything narrower: the
 * same width as the pages' `lg:grid-cols-…`.
 */
export const DETAILS_BESIDE_TREE = "(min-width: 64rem)";
export const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/** Scrolls the page to an element, at once for those who asked for less motion. */
export function bringIntoView(element: HTMLElement | null, block: "start" | "nearest"): void {
  const behavior = window.matchMedia(REDUCED_MOTION).matches ? "instant" : "smooth";
  element?.scrollIntoView({ behavior, block });
}

/**
 * On a page of one column the details of a row are off the screen when it
 * is selected, so selecting it there seems to do nothing. `showDetails(key)`
 * scrolls the page to them; beside the tree they are in view already, and
 * nothing scrolls.
 *
 * It waits until `selected` is the row asked for: the selection is in the
 * URL, so the details are drawn a render or more after it is asked for.
 */
export function useDetailsInView(selected: string | null): {
  panelRef: RefObject<HTMLElement | null>;
  showDetails(key: string): void;
} {
  const panelRef = useRef<HTMLElement>(null);
  // A new object for every request, so the same row can be asked for twice.
  const [wanted, setWanted] = useState<{ key: string } | null>(null);
  const shown = useRef(wanted);

  useEffect(() => {
    if (wanted === null || wanted === shown.current || wanted.key !== selected) {
      return;
    }
    shown.current = wanted;
    if (!window.matchMedia(DETAILS_BESIDE_TREE).matches) {
      bringIntoView(panelRef.current, "start");
    }
  }, [wanted, selected]);

  return { panelRef, showDetails: (key) => setWanted({ key }) };
}
