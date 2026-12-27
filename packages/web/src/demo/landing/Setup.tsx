import { useEffect, useState, type ReactNode } from "react";

import { DEMO_ORIGIN } from "../demo-pages";
import { CopyKey } from "./CopyKey";
import {
  ACCOUNT_LINE,
  doctor,
  EVERY_DAY,
  FIRST_RUN,
  install,
  offlineInstall,
  OFFLINE_FILES,
  offlineRecord,
  offlineReplay,
  otherPort,
  runIt,
  SHOW_LINK,
  startServer,
  type Language,
  type Sample,
  type System,
} from "./setup-samples";
import { Footer, Header } from "./Site";

const SYSTEMS: Record<System, string> = { windows: "Windows", unix: "macOS or Linux" };
const LANGUAGES: Record<Language, string> = { python: "Python", typescript: "TypeScript" };

/** Two keys, one down. Without JavaScript they are hidden, and the page shows both choices. */
function Choice<T extends string>({
  label,
  options,
  chosen,
  onChoose,
}: {
  label: string;
  options: Record<T, string>;
  chosen: T;
  onChoose: (option: T) => void;
}) {
  return (
    <div className="choice needs-js" role="group" aria-label={label}>
      {(Object.entries(options) as [T, string][]).map(([option, name]) => (
        <button key={option} type="button" className="key" aria-pressed={option === chosen} onClick={() => onChoose(option)}>
          {name}
        </button>
      ))}
    </div>
  );
}

/** What to type or save, with a key that copies it. */
function Code({ sample, what }: { sample: Sample; what: string }) {
  return (
    <div className="code">
      <div className="where">
        <span>{sample.where}</span>
        <CopyKey text={sample.text} label={`Copy ${what}`}>
          Copy
        </CopyKey>
      </div>
      {/* It may scroll sideways, so the keyboard can reach it. */}
      <pre tabIndex={0} aria-label={what} className={sample.typed && "sh"}>
        {sample.text}
      </pre>
    </div>
  );
}

interface Chosen {
  system: System;
  language: Language;
}

/** A sample for the visitor's choices. The others are in the page too, hidden: landing.css shows them without JavaScript. */
function ForEach({
  chosen,
  by,
  sample,
  what,
}: {
  chosen: Chosen;
  by: "system" | "language" | "both";
  sample: (system: System, language: Language) => Sample;
  what: string;
}) {
  const systems = by === "language" ? [chosen.system] : (Object.keys(SYSTEMS) as System[]);
  const languages = by === "system" ? [chosen.language] : (Object.keys(LANGUAGES) as Language[]);
  return systems.flatMap((system) =>
    languages.map((language) => (
      <div
        key={`${by === "language" ? "" : system}-${by === "system" ? "" : language}`}
        hidden={system !== chosen.system || language !== chosen.language}
      >
        <Code sample={sample(system, language)} what={what} />
      </div>
    )),
  );
}

function Step({ number, title, says, children }: { number: number; title: string; says: ReactNode; children: ReactNode }) {
  return (
    <li className="step">
      <span className="big" aria-hidden="true">
        {number}
      </span>
      <div>
        <h2>{title}</h2>
        <div className="told">{says}</div>
      </div>
      <div className="do">{children}</div>
    </li>
  );
}

/**
 * The setup page: from nothing to a first recorded run, then what a server
 * of your own needs later. Like the landing page it is rendered to a string
 * and then hydrated, so it reads nothing of the browser while rendering.
 */
export function Setup({ base }: { base: string }) {
  const [system, setSystem] = useState<System>("windows");
  const [language, setLanguage] = useState<Language>("python");
  const chosen = { system, language };

  // The served page is for Windows; a visitor on another system gets theirs.
  useEffect(() => {
    if (!/windows/i.test(navigator.userAgent)) setSystem("unix");
  }, []);

  return (
    <div className="r8 setup" id="top">
      <Header base={base} page="setup" />
      <main>
        <div className="wrap opening">
          <h1>Set it up on your own machine</h1>
          <div className="intro">
            <p>
              Three steps take you to your first recorded run. It needs no LLM key, and your runs stay in a database on
              your machine.
            </p>
            <div>
              <p>
                <b>You need</b> <a href="https://docs.docker.com/get-started/get-docker/">Docker Desktop</a>, open and
                running, and Python 3.10 or Node.js 20, or later. No Docker?{" "}
                <a href="#offline">Try it without a server</a>.
              </p>
              <Choice label="Your system" options={SYSTEMS} chosen={system} onChoose={setSystem} />
            </div>
          </div>
        </div>

        <ol className="steps wrap">
          <Step
            number={1}
            title="Start the server"
            says={
              <p>
                Paste this into a terminal. It makes a folder, downloads one small file, and starts Reincarn8 and its
                database. The first start downloads both, so give it a few minutes.
              </p>
            }
          >
            <ForEach
              chosen={chosen}
              by="system"
              what="the commands that start the server"
              sample={(on) => startServer(on, DEMO_ORIGIN + base)}
            />
          </Step>
          <Step
            number={2}
            title="Make your account"
            says={
              <p>
                Ask the server for its link, and open the one in a line like this. Choose a name, an email and a
                password: they stay in the database on your machine. The next page shows your API key. Save it somewhere
                safe: step 3 needs it, and it is shown only once.
              </p>
            }
          >
            <Code sample={SHOW_LINK} what="the command that shows the link" />
            <pre className="prints" tabIndex={0} aria-label="What it prints">
              {ACCOUNT_LINE}
            </pre>
          </Step>
          <Step
            number={3}
            title="Record your first run"
            says={
              <>
                <p>
                  Install the SDK, save the small script, and run it with your key in place of <code>at_your_key</code>.
                </p>
                <Choice label="Your language" options={LANGUAGES} chosen={language} onChoose={setLanguage} />
                <p>
                  Then look at <a href="http://localhost:4000">localhost:4000</a>. <b>my-first-agent</b> is at the top of
                  the list. Open it to see its call to search_notes, with what went in and what came out.
                </p>
              </>
            }
          >
            <ForEach chosen={chosen} by="both" what="the install commands" sample={install} />
            <ForEach chosen={chosen} by="language" what="the script" sample={(_, using) => FIRST_RUN[using]} />
            <ForEach chosen={chosen} by="both" what="the commands that run it" sample={runIt} />
          </Step>
        </ol>

        <section className="band replay">
          <div className="wrap">
            <h2>Now your own agent</h2>
            <p className="side">
              Wrap your LLM client and mark your tools the same way. Its runs then show up in the viewer, ready to replay
              from any step.
            </p>
            <div className="start">
              <a className="key go" href={`${base}#install`}>
                See the lines to add
              </a>
              <a className="key" href={`${base}docs/integrations`}>
                All integrations
              </a>
            </div>
          </div>
        </section>

        <section className="wrap later" id="every-day">
          <h2>Later on</h2>
          <p className="side">
            Type these in the folder from step 1. The server also starts again whenever Docker does. Backups, settings and
            HTTPS are in <a href={`${base}docs/self-hosting`}>Self-hosting</a>.
          </p>
          <dl>
            {EVERY_DAY.map(({ want, command }) => (
              <div key={want}>
                <dt>{want}</dt>
                <dd>
                  <code>{command}</code>
                  <CopyKey text={command} label={`Copy: ${want}`}>
                    Copy
                  </CopyKey>
                </dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="wrap trouble" id="trouble">
          <h2>If it doesn’t work</h2>
          <div className="cases">
            <div>
              <h3>Docker says it can’t connect, or names dockerDesktopLinuxEngine</h3>
              <p>Docker Desktop isn’t running. Open it, wait until it says it is, and run the command again.</p>
            </div>
            <div>
              <h3>“Port is already allocated”</h3>
              <p>
                Another program uses port 4000. Start the server on another one, then go on with step 2, with 4010 in
                place of 4000 in its link. A new terminal needs the first two lines again.
              </p>
              <ForEach chosen={chosen} by="system" what="the commands for another port" sample={otherPort} />
            </div>
            <div>
              <h3>Your run isn’t in the list</h3>
              <p>
                Run the doctor in the same terminal as your script. It checks the server and the key, and says what to
                fix.
              </p>
              <ForEach chosen={chosen} by="both" what="the command that checks your setup" sample={doctor} />
            </div>
          </div>
        </section>

        <section className="wrap offline" id="offline">
          <div className="lead">
            <h2>Try it without a server</h2>
            <p className="side">
              Record a small agent’s run as a file, then replay it as a test. No Docker, no API key, about two minutes.
            </p>
            <Choice label="The example’s language" options={LANGUAGES} chosen={language} onChoose={setLanguage} />
          </div>
          <ol>
            <li>
              <p>In a new, empty folder, install the SDK.</p>
              <ForEach chosen={chosen} by="both" what="the example’s install commands" sample={offlineInstall} />
            </li>
            <li>
              <p>Save the agent and its test, side by side.</p>
              <ForEach chosen={chosen} by="language" what="the example agent" sample={(_, using) => OFFLINE_FILES[using][0]} />
              <ForEach chosen={chosen} by="language" what="the example test" sample={(_, using) => OFFLINE_FILES[using][1]} />
            </li>
            <li>
              <p>Record the run once. It is saved in the folder cassettes.</p>
              <ForEach chosen={chosen} by="both" what="the command that records" sample={offlineRecord} />
            </li>
            <li>
              <p>Replay it. The test passes without calling the tool or the model.</p>
              <ForEach chosen={chosen} by="both" what="the command that replays" sample={offlineReplay} />
            </li>
            <li>
              <p>
                In the agent, change “Do I need an umbrella?” to “Should I take an umbrella?” and replay again. The test
                fails, and names the step that changed.
              </p>
            </li>
          </ol>
        </section>
      </main>
      <Footer base={base} page="setup" />
    </div>
  );
}
