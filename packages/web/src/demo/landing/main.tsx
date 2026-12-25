import { hydrateRoot } from "react-dom/client";

import { Landing } from "./Landing";
import "./landing.css";

/** The landing page's entry (landing.html, in the demo build only): it brings the prerendered page to life. */
const root = document.getElementById("root");
if (root === null) {
  throw new Error("landing.html has no #root element");
}
hydrateRoot(root, <Landing base={import.meta.env.BASE_URL} />);
