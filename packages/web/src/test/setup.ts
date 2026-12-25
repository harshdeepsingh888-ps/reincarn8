import "@testing-library/jest-dom/vitest";

import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

import { DETAILS_BESIDE_TREE } from "../lib/details-in-view";

/**
 * jsdom does no layout, so every element is 0 px tall and the virtualized
 * span tree would render no rows. Give the tree a 600 × 800 viewport, the
 * way a browser would.
 */
for (const [property, size] of [
  ["clientHeight", 600],
  ["clientWidth", 800],
] as const) {
  Object.defineProperty(HTMLElement.prototype, property, {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute("role") === "tree" ? size : 0;
    },
  });
}

/**
 * Nor does jsdom have media queries or page scrolling. Every test is on a
 * wide screen, where the details are beside the tree, unless it says
 * otherwise (SelectionInView.test.tsx).
 */
window.matchMedia = (media) =>
  Object.assign(new EventTarget(), {
    media,
    matches: media === DETAILS_BESIDE_TREE,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
  });
Element.prototype.scrollIntoView = () => undefined;

afterEach(() => {
  cleanup();
});
