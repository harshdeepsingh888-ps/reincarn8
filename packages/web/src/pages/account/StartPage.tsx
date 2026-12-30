import { useEffect, useState, type ReactNode } from "react";
import { Link, Navigate, useNavigate } from "react-router";

import type { Project } from "../../api/account";
import { useHasRuns, useReadRunsAgain } from "../../api/queries";
import { CodePanel } from "../../components/CodePanel";
import { helpLinkClass } from "../../components/AuthPage";
import { LANGUAGE_NAMES, LanguageTabs, type Language } from "../../components/LanguageTabs";
import { LimitNotice } from "../../components/LimitNotice";
import { LoadSampleRuns } from "../../components/SampleRuns";
import { FormProblem } from "../../components/TextField";
import { useConnection, useSignedIn } from "../../connection/ConnectionProvider";
import { LIST_PATH } from "../../lib/list-path";
import { cliBaseUrl } from "../../lib/make-test";
import { usePageTitle } from "../../lib/page-title";
import { SITE_URL } from "../../lib/site";

interface Sample {
  install: string;
  code: string;
  docs: string;
  /** Its part about what is kept out of a recording. */
  masking: string;
}

/** The fewest lines that record a run, as each SDK's README has them. Both also trace Anthropic and Gemini clients. */
export const SAMPLES: Readonly<Record<Language, Sample>> = {
  python: {
    install: "pip install reincarn8",
    code: `from openai import OpenAI
from reincarn8 import Reincarn8, wrap_openai

r8 = Reincarn8()  # reads REINCARN8_API_KEY
client = wrap_openai(OpenAI(), reincarn8=r8)

@r8.trace("my-agent")
def agent(question):
    ...  # your agent, calling the model with client

agent("Do I need an umbrella today?")
r8.shutdown()  # sends what is still queued`,
    docs: "docs/python",
    masking: "docs/python#hiding-secrets",
  },
  typescript: {
    install: "npm install @reincarn8/sdk",
    code: `import OpenAI from "openai";
import { createReincarn8, wrapOpenAI } from "@reincarn8/sdk";

const r8 = createReincarn8(); // reads REINCARN8_API_KEY
const openai = wrapOpenAI(new OpenAI());

async function main() {
  await r8.trace("my-agent", async () => {
    // Your agent, calling the model with openai.
  });
  await r8.shutdown(); // sends what is still queued
}

void main();`,
    docs: "docs/typescript",
    masking: "docs/typescript#mask",
  },
};

/** A key and the lines to add: for a project with no runs with the wait for the first one, and later for its next agent. */
export function StartPage() {
  const person = useSignedIn();
  if (person === null) {
    // With an API key the empty list says what to do.
    return <Navigate to={LIST_PATH} replace />;
  }
  return <Setup key={person.project.id} project={person.project} />;
}

function Setup({ project }: { project: Project }) {
  const navigate = useNavigate();
  const { hasRuns, hasSamples, asked } = useHasRuns(project.lastRunAt !== null);
  // Only a run that arrives while the page waits for it turns the page into the list.
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (asked && !hasRuns) {
      setWaited(true);
    }
  }, [asked, hasRuns]);
  const title = hasRuns ? "Set up another agent" : "Record your first run";
  usePageTitle(title);
  const [language, setLanguage] = useState<Language>("python");
  const sample = SAMPLES[language];
  const { newKey, access } = useConnection();
  const apiKey = newKey?.projectId === project.id ? newKey.key : null;
  const server = cliBaseUrl(window.location.origin);
  // Both at once, to paste into one place. The server at the SDKs' own default address needs only the key.
  const lines = apiKey === null || server === null ? null : `REINCARN8_BASE_URL=${server}\nREINCARN8_API_KEY=${apiKey}`;
  const isElsewhere = access.state === "signed-in" && access.github !== null;

  if (hasRuns && waited) {
    return <ToTheRuns />;
  }
  return (
    <div className="flex max-w-[812px] flex-col gap-8 pt-3 pb-12 sm:pt-6">
      <LimitNotice />
      <div className="flex flex-col gap-1.5">
        <h1 className="text-[32px] sm:text-[40px]">{title}</h1>
        <p className="text-gray-600 dark:text-gray-400">
          {hasRuns ? (
            <>
              The same three steps as for the first. Its runs join the others in{" "}
              <b className="[overflow-wrap:anywhere]">{project.name}</b>.
            </>
          ) : (
            "Three steps, and this page turns into the list of your runs."
          )}
        </p>
        {!hasRuns && (
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2.5">
            <p>No agent at hand? Look around in four sample runs first.</p>
            {hasSamples ? (
              <Link to={LIST_PATH} className="key">
                Go to the sample runs
              </Link>
            ) : (
              <LoadSampleRuns onLoaded={() => void navigate(LIST_PATH)} />
            )}
          </div>
        )}
      </div>
      <ol className="flex flex-col gap-8">
        <Step number={1} title={lines === null ? "Keep your API key" : "Put these two lines where your agent runs"}>
          <KeyStep project={project} apiKey={apiKey} lines={lines} keyName={hasRuns ? "another agent" : undefined} />
        </Step>
        <Step number={2} title="Add these lines to your agent">
          <LanguageTabs language={language} onLanguage={setLanguage}>
            <p className="text-gray-600 dark:text-gray-400">
              Install the SDK with <code>{sample.install}</code>
              {lines === null && (
                <>
                  , and set <code>REINCARN8_API_KEY</code> to your key
                  {server !== null && (
                    <>
                      {" "}
                      and <code>REINCARN8_BASE_URL</code> to <code>{server}</code>
                    </>
                  )}
                </>
              )}
              .
            </p>
            <CodePanel title={LANGUAGE_NAMES[language]} text={sample.code} copy="Copy" copyLabel="Copy the code" />
          </LanguageTabs>
          <p className="text-[15px] text-gray-600 dark:text-gray-400">
            With another client or a framework?{" "}
            <a href={`${SITE_URL}${sample.docs}`} target="_blank" rel="noreferrer" className={helpLinkClass}>
              See the docs
            </a>
          </p>
          {isElsewhere && (
            <p className="text-[15px] text-gray-600 dark:text-gray-400">
              A run holds what your agent said and was told. Personal details in there?{" "}
              <a href={`${SITE_URL}${sample.masking}`} target="_blank" rel="noreferrer" className={helpLinkClass}>
                Mask them
              </a>{" "}
              before they leave your computer.
            </p>
          )}
        </Step>
        <Step number={3} title="Run your agent">
          {hasRuns ? (
            <p className="text-gray-600 dark:text-gray-400">Its run is at the top of the list as soon as it arrives.</p>
          ) : (
            <div role="status" className="flex items-center gap-3.5 rounded bg-[#66d3e8] px-4 py-3.5 font-semibold text-ink">
              <Reel />
              Waiting for your first run. It shows up here by itself.
            </div>
          )}
          <div>
            <Link to={LIST_PATH} className="key">
              {hasRuns ? "Go to your runs" : hasSamples ? "Go to the list" : "Go to the empty list"}
            </Link>
          </div>
        </Step>
      </ol>
    </div>
  );
}

/** To the list, which may have been read just before the run came. */
function ToTheRuns() {
  const readAgain = useReadRunsAgain();
  useEffect(() => void readAgain(), [readAgain]);
  return <Navigate to={LIST_PATH} replace />;
}

function Step({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3.5 sm:gap-6">
      <span aria-hidden="true" className="w-[26px] shrink-0 font-title text-[32px] leading-none font-extrabold [font-stretch:78%] sm:w-10 sm:text-[40px]">
        {number}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        <h2 className="text-[22px]">{title}</h2>
        {children}
      </div>
    </li>
  );
}

interface KeyStepProps {
  project: Project;
  /** Null when this page does not have one to show. */
  apiKey: string | null;
  /** The key and the server's address, where the SDKs need to be told both. */
  lines: string | null;
  /** What a key made here is called in the list of keys, when it is not for the first run. */
  keyName: string | undefined;
}

function KeyStep({ project, apiKey, lines, keyName }: KeyStepProps) {
  const { makeKey } = useConnection();
  const [making, setMaking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (lines !== null) {
    return (
      <>
        <p className="text-gray-600 dark:text-gray-400">
          The second is your API key: who has it can read and send this project’s runs. You get it only now; if you lose it,
          this page makes you another.
        </p>
        <CodePanel title="Your agent’s environment, such as its .env file" text={lines} copy="Copy both" copyLabel="Copy both lines" secret={apiKey ?? undefined} />
      </>
    );
  }
  if (apiKey !== null) {
    return (
      <>
        <p className="text-gray-600 dark:text-gray-400">
          Your agent sends its runs with it, and who has it can read them. You get it only now; if you lose it, this page
          makes you another.
        </p>
        <CodePanel title="Your API key" text={apiKey} copy="Copy" copyLabel="Copy your API key" secret={apiKey} />
      </>
    );
  }

  async function make() {
    setMaking(true);
    setProblem(null);
    try {
      await makeKey(project.id, keyName);
    } catch {
      setProblem("Could not make a key. Try again.");
    } finally {
      setMaking(false);
    }
  }

  return (
    <>
      <p className="text-gray-600 dark:text-gray-400">
        Your agent sends its runs with it. The server shows a key once, when it is made. If you kept one for this
        project, use that.
      </p>
      <FormProblem>{problem}</FormProblem>
      <div>
        <button type="button" onClick={() => void make()} disabled={making} className="key go">
          {making ? "Making…" : "Make a key"}
        </button>
      </div>
    </>
  );
}

/** A reel that turns while the page waits. */
function Reel() {
  return (
    <svg viewBox="0 0 54 54" width="34" height="34" aria-hidden="true" className="turning shrink-0">
      <circle cx="27" cy="27" r="27" fill="#1d1140" />
      <circle cx="27" cy="27" r="17" fill="#66d3e8" />
      <path d="M27 8v9M27 37v9M8 27h9M37 27h9" stroke="#66d3e8" strokeWidth="5" />
    </svg>
  );
}
