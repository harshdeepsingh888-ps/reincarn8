import { pythonReplaySnippet, replaySnippet } from "../lib/replay";
import { CopyButton } from "./CopyButton";
import { LANGUAGE_NAMES, type Language } from "./LanguageTabs";

/** Code to copy, under its label. */
export function CodeBlock({ label, text }: { label: string; text: string }) {
  return (
    <div className="rounded-md border border-gray-200 dark:border-gray-800">
      <div className="flex items-center border-b border-gray-200 px-3 py-1 text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
        {label}
        <span className="ml-auto">
          <CopyButton text={text} label={`Copy the ${label}`} />
        </span>
      </div>
      <pre className="overflow-x-auto p-3 text-xs">
        <code>{text}</code>
      </pre>
    </div>
  );
}

/**
 * The script that replays a trace from one of its spans, in one language.
 * The note is the sentence docs/REPLAY.md has over its TypeScript block.
 */
export function ReplayCode({ traceId, spanId, language }: { traceId: string; spanId: string; language: Language }) {
  const snippet = language === "typescript" ? replaySnippet : pythonReplaySnippet;
  return (
    <>
      <CodeBlock label={`${LANGUAGE_NAMES[language]} replay code`} text={snippet(traceId, spanId)} />
      {language === "typescript" && (
        <p className="text-xs text-gray-600 dark:text-gray-400">
          It awaits, so put it inside an async function (or a <code>.mts</code> file, where top-level <code>await</code>{" "}
          works).
        </p>
      )}
    </>
  );
}
