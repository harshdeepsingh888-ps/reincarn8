import { hydrateRoot } from "react-dom/client";

import { copyText } from "../../lib/copy";
import { Header } from "./Site";
import "./landing.css";

/** The docs' entry (docs.html, in the demo build only): the header comes to life, and the Copy keys work. */
const root = document.getElementById("root");
if (root === null) {
  throw new Error("docs.html has no #root element");
}
hydrateRoot(root, <Header base={import.meta.env.BASE_URL} page="docs" />);

document.addEventListener("click", (event) => {
  const key = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-copy]") : null;
  const sample = key?.closest(".code")?.querySelector("pre")?.textContent;
  const status = key?.nextElementSibling;
  if (!key || !status || typeof sample !== "string") {
    return;
  }
  void copyText(sample).then((ok) => {
    key.textContent = status.textContent = ok ? "Copied" : "Not copied";
    setTimeout(() => {
      key.textContent = "Copy";
      status.textContent = "";
    }, 1800);
  });
});
