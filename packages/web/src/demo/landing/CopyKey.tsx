import { useEffect, useState } from "react";

import { copyText } from "../../lib/copy";

interface CopyKeyProps {
  text: string;
  /** What it copies, for screen readers. */
  label: string;
  /** What it says until it is pressed. */
  children: string;
  className?: string;
}

/**
 * A button that copies a command, and says for a moment whether it did. Its
 * name stays what it copies, so a status next to it tells screen readers.
 */
export function CopyKey({ text, label, children, className = "" }: CopyKeyProps) {
  const [copied, setCopied] = useState<{ ok: boolean } | null>(null);

  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  const result = copied === null ? null : copied.ok ? "Copied" : "Not copied";
  return (
    <>
      <button
        type="button"
        className={`key needs-js ${className}`.trim()}
        onClick={() => void copyText(text).then((ok) => setCopied({ ok }))}
        aria-label={label}
      >
        {result ?? children}
      </button>
      <span className="unseen" role="status">
        {result}
      </span>
    </>
  );
}
