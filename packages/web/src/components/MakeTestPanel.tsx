import { useId, useMemo, useState, type ReactNode } from "react";

import { useSpanDetail, useTraceOutline } from "../api/queries";
import type { TraceOutline } from "../api/types";
import { useConnection } from "../connection/ConnectionProvider";
import {
  cliBaseUrl,
  failedStep,
  makeTest,
  outputCheck,
  CLONE_PLACEHOLDER,
  testAvailability,
  toolNames,
  type TestFile,
} from "../lib/make-test";
import { fullReplayRefusal, pythonReplaySnippet, replayPlan, replaySnippet } from "../lib/replay";
import { CopyButton } from "./CopyButton";
import { Dialog } from "./Dialog";
import { DocLink } from "./DocLink";

type Language = "typescript" | "python";

const LANGUAGES = [
  { key: "typescript", label: "TypeScript" },
  { key: "python", label: "Python" },
] as const;

/** The language last picked, so the failed run's panel and its replay's open on the same tab. */
let lastLanguage: Language = "typescript";

/** For tests: start the next panel on TypeScript again. */
export function resetMakeTestLanguage(): void {
  lastLanguage = "typescript";
}

const buttonClass =
  "rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium hover:bg-gray-100 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 aria-disabled:hover:bg-transparent dark:border-gray-700 dark:hover:bg-gray-800";

/**
 * "Make this a test": opens a panel with the command that pulls the trace
 * as a cassette and a test file that replays it offline. For a trace no
 * test can replay, the button is marked disabled but still takes focus and
 * taps, and is described by the reason, which MakeTestUnavailable shows
 * with the id `reasonId`.
 */
export function MakeTestButton({ outline, reasonId }: { outline: TraceOutline; reasonId: string }) {
  const [open, setOpen] = useState(false);
  const availability = useMemo(() => testAvailability(outline), [outline]);
  return (
    <>
      <button
        type="button"
        aria-disabled={availability.available ? undefined : true}
        aria-describedby={availability.available ? undefined : reasonId}
        onClick={() => availability.available && setOpen(true)}
        className={buttonClass}
      >
        Make this a test
      </button>
      {open && availability.available && <MakeTestDialog outline={outline} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Why "Make this a test" is off for this trace, as text next to the button; nothing when it is on. */
export function MakeTestUnavailable({ outline, id, className = "" }: { outline: TraceOutline; id: string; className?: string }) {
  const availability = useMemo(() => testAvailability(outline), [outline]);
  return availability.available ? null : (
    <p id={id} className={`text-xs text-gray-600 dark:text-gray-400 ${className}`}>
      {availability.reason}
      {availability.seeDocs && (
        <>
          {" "}
          See <DocLink file="TESTING.md" />.
        </>
      )}
    </p>
  );
}

/** The button for a trace whose outline this page has not loaded: the diff page's head. */
export function MakeTestButtonFor({ traceId }: { traceId: string }) {
  const outline = useTraceOutline(traceId);
  const reasonId = useId();
  if (!outline.isSuccess) {
    return null;
  }
  return (
    <>
      <MakeTestButton outline={outline.data} reasonId={reasonId} />
      <MakeTestUnavailable outline={outline.data} id={reasonId} className="mt-1" />
    </>
  );
}

function MakeTestDialog({ outline, onClose }: { outline: TraceOutline; onClose(): void }) {
  const { trace } = outline;
  // One choice for every code block, kept for the next panel this session.
  const [language, setLanguageState] = useState<Language>(() => lastLanguage);
  function setLanguage(next: Language) {
    lastLanguage = next;
    setLanguageState(next);
  }
  if (trace.status === "error") {
    return <FailedRunDialog outline={outline} onClose={onClose} language={language} onLanguage={setLanguage} />;
  }
  return (
    <Dialog
      title="Make this a test"
      onClose={onClose}
      description={
        <p>
          Pull this run into your repository as a cassette, and add a test that replays it offline: no model is
          called and no key is needed. It checks the outcome (how the run ended, its answer and the tools it called)
          rather than every detail, and still fails when a call before the end changes. Edit the checks to say what
          matters.
        </p>
      }
    >
      <TestFiles outline={outline} language={language} onLanguage={setLanguage} />
    </Dialog>
  );
}

interface LanguageProps {
  language: Language;
  onLanguage(language: Language): void;
}

/** TypeScript and Python tabs over `children`, the panel for the chosen language. */
function LanguageTabs({ language, onLanguage, children }: LanguageProps & { children: ReactNode }) {
  const tabsId = useId();
  return (
    <div>
      <div role="tablist" aria-label="Language" className="flex gap-1 border-b border-gray-200 dark:border-gray-800">
        {LANGUAGES.map((tab) => (
          <button
            key={tab.key}
            type="button"
            role="tab"
            id={`${tabsId}-${tab.key}`}
            aria-selected={language === tab.key}
            aria-controls={`${tabsId}-panel`}
            onClick={() => onLanguage(tab.key)}
            className={`-mb-px border-b-2 px-3 py-1.5 text-sm ${
              language === tab.key
                ? "border-indigo-600 font-medium text-indigo-700 dark:text-indigo-300"
                : "border-transparent text-gray-600 hover:text-gray-900 dark:text-gray-400"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${language}`} className="space-y-3 pt-3">
        {children}
      </div>
    </div>
  );
}

function TestFiles({ outline, language, onLanguage }: { outline: TraceOutline } & LanguageProps) {
  const { trace } = outline;
  const root = useSpanDetail(trace.traceId, trace.rootSpanId);
  const { connection } = useConnection();

  const made = useMemo(() => {
    if (root.isPending) {
      return null;
    }
    const output = root.isSuccess && "output" in root.data ? root.data.output : undefined;
    return makeTest({
      traceId: trace.traceId,
      name: trace.name ?? "trace",
      tools: toolNames(outline),
      output: outputCheck(output, root.isSuccess ? root.data.attributes : undefined),
    });
  }, [root.isPending, root.isSuccess, root.data, trace.traceId, trace.name, outline]);

  if (made === null) {
    return (
      <p role="status" className="text-sm text-gray-500">
        Loading the run&apos;s output…
      </p>
    );
  }

  const baseUrl = cliBaseUrl(connection?.baseUrl);
  const file = made[language];
  const refusal = fullReplayRefusal(outline.spans);
  return (
    <LanguageTabs language={language} onLanguage={onLanguage}>
      {refusal !== null && (
        <p
          role="note"
          aria-label="Replay refused"
          className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100"
        >
          <strong>This test would fail: the SDK will refuse its replay.</strong> It needs the recorded result of{" "}
          <code>{refusal.span.name}</code>, but {refusal.reason}.
          {refusal.count > 1 && <> It is the first of {refusal.count.toLocaleString("en-US")} such calls.</>} Record the
          run again so that every call can be served: see &quot;What can be replayed&quot; in{" "}
          <DocLink file="REPLAY.md" section="what-can-be-replayed" />.
        </p>
      )}
      <p className="text-sm">
        1. Pull the trace, from your project&apos;s folder, with <code>REINCARN8_API_KEY</code>
        {baseUrl !== null ? (
          <>
            {" "}
            and <code>REINCARN8_BASE_URL={baseUrl}</code>
          </>
        ) : null}{" "}
        set in your shell (or in a <code>.env</code> file in the folder you run it from):
      </p>
      {/* pre-release-note: npm pypi */}
      <p className="text-xs text-gray-600 dark:text-gray-400" data-install-note="">
        The packages aren&apos;t on npm or PyPI yet.{" "}
        {language === "typescript" ? (
          <>
            The command runs the CLI from a clone of Reincarn8: <code>{CLONE_PLACEHOLDER}</code> is its folder, where{" "}
            <code>npm install</code> and <code>npm run build</code> have run once.
          </>
        ) : (
          <>
            <code>python -m reincarn8</code> comes with the package installed from GitHub:{" "}
            <code>pip install &quot;git+https://github.com/harshdeepsingh888-ps/reincarn8#subdirectory=python&quot;</code>.
          </>
        )}
      </p>
      <CodeBlock label={`${language === "typescript" ? "TypeScript" : "Python"} pull command`} text={file.command} />
      <p className="text-sm">
        2. Save this as <code>{file.fileName}</code>, and point it at your agent:
      </p>
      <CodeBlock label={`${language === "typescript" ? "TypeScript" : "Python"} test file`} text={file.code} />
      <RunIt file={file} language={language} />
    </LanguageTabs>
  );
}

function RunIt({ file, language }: { file: TestFile; language: Language }) {
  return (
    <p className="text-xs text-gray-600 dark:text-gray-400">
      3. Commit the cassette ({file.cassettePath}) with the test. It runs offline wherever your tests run
      {language === "typescript" ? " (node:test, vitest or jest)" : " (pytest)"}; in GitHub Actions, the replay-tests
      action adds a summary of each replay. See <DocLink file="TESTING.md" />.
    </p>
  );
}

function CodeBlock({ label, text }: { label: string; text: string }) {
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
 * A failed run makes no passing test: replayed offline, it fails the same
 * way. The test comes from the replay that checks the fix instead.
 */
function FailedRunDialog({ outline, onClose, language, onLanguage }: { outline: TraceOutline; onClose(): void } & LanguageProps) {
  const step = failedStep(outline);
  const plan = step === null ? undefined : replayPlan(outline, step.spanId);
  return (
    <Dialog
      title="Make this a test"
      onClose={onClose}
      description={<p>This run failed. A test from it can only pass after the fix.</p>}
    >
      <ol className="list-decimal space-y-3 pl-5 text-sm">
        <li>Fix the bug.</li>
        <li>
          {step !== null && plan?.available === true ? (
            <>
              Replay from the first failed step, <code>{step.name}</code>, where your agent runs.{" "}
              {plan.refusal !== null ? (
                <>
                  But the SDK will refuse that replay: it needs the recorded result of{" "}
                  <code>{plan.refusal.span.name}</code>, and {plan.refusal.reason}. Select{" "}
                  <code>{plan.refusal.span.name}</code> in the trace and use <strong>Replay from here</strong> there.
                </>
              ) : plan.steps > 0 ? (
                "The calls before it are served from this recording; from it on, the run is live and uses your fix."
              ) : (
                "Nothing before it can be served, so the whole run is live and uses your fix."
              )}
              <div className="mt-2">
                <LanguageTabs language={language} onLanguage={onLanguage}>
                  {language === "typescript" ? (
                    <CodeBlock label="TypeScript replay code" text={replaySnippet(outline.trace.traceId, step.spanId)} />
                  ) : (
                    <CodeBlock label="Python replay code" text={pythonReplaySnippet(outline.trace.traceId, step.spanId)} />
                  )}
                </LanguageTabs>
              </div>
            </>
          ) : (
            <>Run the agent again with the fix, recorded by the Reincarn8 SDK.</>
          )}
        </li>
        <li>
          That run is recorded as a new trace, listed under <strong>Replays</strong> on the failed run&apos;s page.
          Open it, or compare it with the failed run, and press <strong>Make this a test</strong> there for an offline
          test of the fixed run.
        </li>
      </ol>
    </Dialog>
  );
}
