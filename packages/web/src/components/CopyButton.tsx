import { useEffect, useState } from "react";

import { copyText } from "../lib/copy";

interface CopyButtonProps {
  text: string;
  label: string;
  /** What it says until it is pressed. */
  children?: string;
}

/** Copies `text` to the clipboard; says so for a moment, or that it could not. */
export function CopyButton({ text, label, children = "Copy" }: CopyButtonProps) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (state === "idle") {
      return;
    }
    const timer = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(timer);
  }, [state]);

  return (
    <button
      type="button"
      onClick={() => void copyText(text).then((ok) => setState(ok ? "copied" : "failed"))}
      aria-label={label}
      className="key small whitespace-nowrap"
    >
      <span aria-live="polite">
        {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : children}
      </span>
    </button>
  );
}
