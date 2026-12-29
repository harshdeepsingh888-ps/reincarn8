import { useState, type ClipboardEvent } from "react";

import { CopyButton } from "./CopyButton";

interface CodePanelProps {
  /** Where the text goes, or what it is. */
  title: string;
  text: string;
  /** What the button says, and what it copies for screen readers. */
  copy: string;
  copyLabel: string;
  /** An API key in `text`. Only its start is on the screen until someone presses Show; Copy takes all of it either way. */
  secret?: string;
}

/** As much of a key as the list in Settings shows. */
const KEY_START = 11;
/** The same number for every key. */
const DOTS = "•".repeat(16);

/** Something to take from the page: a command, a key or code, on ink in both themes. Long lines wrap. */
export function CodePanel({ title, text, copy, copyLabel, secret }: CodePanelProps) {
  const [shown, setShown] = useState(false);
  const hidden = secret === undefined || shown ? null : secret.slice(KEY_START);
  const [before = "", after = ""] = hidden === null ? [] : text.split(hidden);

  // Someone who selects the lines by hand would paste the dots into their .env file.
  function copySelected(event: ClipboardEvent) {
    const selected = document.getSelection()?.toString() ?? "";
    if (hidden !== null && selected.includes(DOTS)) {
      event.preventDefault();
      event.clipboardData.setData("text/plain", selected.replace(DOTS, () => hidden));
    }
  }

  return (
    <div className="rounded-lg bg-ink px-[18px] pt-3 pb-4 text-paper dark:bg-[#25124f]">
      <div className="flex min-h-[34px] items-center justify-between gap-3">
        <span className="text-[13px] font-semibold text-[#cfc3ea]">{title}</span>
        <span className="on-ink flex shrink-0 gap-2">
          {secret !== undefined && (
            <button type="button" onClick={() => setShown(!shown)} aria-label={shown ? "Hide the key" : "Show the key"} className="key small">
              {shown ? "Hide" : "Show"}
            </button>
          )}
          <CopyButton text={text} label={copyLabel}>
            {copy}
          </CopyButton>
        </span>
      </div>
      <pre onCopy={copySelected} className="mt-1.5 text-[13px] leading-[1.75] [overflow-wrap:anywhere] whitespace-pre-wrap">
        {hidden === null ? (
          text
        ) : (
          <>
            {before}
            <span role="img" aria-label="(the rest is hidden)">
              {DOTS}
            </span>
            {after}
          </>
        )}
      </pre>
    </div>
  );
}
