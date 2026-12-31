import { hydrateRoot } from "react-dom/client";

import { Open } from "./Open";
import "./landing.css";

/** The entry of the page that opens the app (open.html, in the demo build only): it brings the prerendered page to life. */
const root = document.getElementById("root");
if (root === null) {
  throw new Error("open.html has no #root element");
}
hydrateRoot(root, <Open base={import.meta.env.BASE_URL} />);
