import { hydrateRoot } from "react-dom/client";

import { Setup } from "./Setup";
import "./landing.css";

/** The setup page's entry (setup.html, in the demo build only): it brings the prerendered page to life. */
const root = document.getElementById("root");
if (root === null) {
  throw new Error("setup.html has no #root element");
}
hydrateRoot(root, <Setup base={import.meta.env.BASE_URL} />);
