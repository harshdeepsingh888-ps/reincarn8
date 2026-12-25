import { useState } from "react";

import { docUrl, DOCS_REF, REPO_URL } from "../../lib/repo";
import { Cassette } from "./Cassette";
import { CopyKey } from "./CopyKey";
import { Knot } from "./Knot";
import { LABELS, stepsAt, type Part } from "./run";
import { flipTheme } from "./theme";

const PIP_INSTALL = "pip install reincarn8";
const MCP_ADD =
  "claude mcp add --env REINCARN8_API_KEY=at_your_key --transport stdio reincarn8 -- npx -y @reincarn8/mcp";

/** The two-minute example, in the released Python README. */
export const EXAMPLE_URL = `${REPO_URL}/blob/${DOCS_REF}/python/README.md#try-it-offline`;

/** The page's pictures, which finish-demo.ts puts next to it. */
export const MARK_SMALL = "mark-216.webp";
export const MARK_LARGE = "mark-600.webp";

const SECTIONS = [
  { href: "#run", name: "Demo" },
  { href: "#install", name: "Install" },
  { href: "#claude", name: "Claude Code" },
  { href: "#fit", name: "Is it for you?" },
  { href: REPO_URL, name: "GitHub" },
];

const KEYS: ReadonlyArray<{ part: Part; name: string; icon: string | null }> = [
  { part: 0, name: "Play the run", icon: "M3 1 17 9 3 17Z" },
  { part: 1, name: "Stop at step 7", icon: "M2 1H7V17H2ZM11 1H16V17H11Z" },
  { part: 2, name: "Fix and replay", icon: "M9 2V16L0 9ZM18 2V16L9 9Z" },
  // Record: a circle, not a path.
  { part: 3, name: "Keep as a test", icon: null },
];

const REPLAY_CALL = `r8.replay(
    run_agent,
    source_trace_id="9f2c…",
    from_span_id="b71e…",
    live_tools=["search_notes",
                "save_quiz"],
)`;

/** The theme button. It says both themes' words, and CSS shows the ones for the page's theme (theme.ts). */
function ThemeButton() {
  return (
    <button type="button" className="key themebtn needs-js" onClick={flipTheme}>
      <svg className="if-light" viewBox="0 0 18 18" aria-hidden="true">
        <path d="M15.8 11.2A7.2 7.2 0 0 1 6.8 2.2 7.2 7.2 0 1 0 15.8 11.2Z" />
      </svg>
      <svg className="if-dark" viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r="4" />
        <path d="M8 0h2v3H8zM8 15h2v3H8zM0 8h3v2H0zM15 8h3v2h-3zM2 3.4 3.4 2l2.1 2.1-1.4 1.4zM12.5 13.9l1.4-1.4L16 14.6 14.6 16zM14.6 2 16 3.4l-2.1 2.1-1.4-1.4zM4.1 12.5l1.4 1.4L3.4 16 2 14.6z" />
      </svg>
      <span className="word if-light" aria-hidden="true">
        Dark mode
      </span>
      <span className="word if-dark" aria-hidden="true">
        Light mode
      </span>
      <span className="unseen if-light">Switch to dark mode</span>
      <span className="unseen if-dark">Switch to light mode</span>
    </button>
  );
}

function Header({ mark }: { mark: string }) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <header>
      <nav className="wrap" aria-label="Main">
        <div className="bar">
          <a className="home" href="#top" aria-label="Reincarn8, back to top">
            <span className="badge">
              <img src={mark} alt="" width="36" height="36" />
            </span>
            <span className="mark">
              Reincarn<span>8</span>
            </span>
          </a>
          <div className="tools">
            <div className="links">
              {SECTIONS.map(({ href, name }) => (
                <a key={href} className="nav" href={href}>
                  {name}
                </a>
              ))}
            </div>
            <ThemeButton />
            <button
              type="button"
              className="key menubtn needs-js"
              onClick={() => setMenuOpen(!menuOpen)}
              aria-expanded={menuOpen}
            >
              {menuOpen ? "Close" : "Menu"}
            </button>
          </div>
        </div>
        {menuOpen && (
          <div className="menu">
            {SECTIONS.map(({ href, name }) => (
              <a key={href} className="nav" href={href} onClick={() => setMenuOpen(false)}>
                {name}
              </a>
            ))}
          </div>
        )}
      </nav>
    </header>
  );
}

/** What the run shows at each key, next to the cassette. */
function Story({ part }: { part: Part }) {
  switch (part) {
    case 0:
      return (
        <>
          <h2>It finished, and saved the wrong quiz</h2>
          <p>
            A teacher asked for a quiz on database normalization. The agent ran nine steps, showed no error, and saved
            five questions on operating systems. The first one asks which CPU scheduling algorithm uses a time quantum.
          </p>
          <p className="caption">Without a recording, this is all you get:</p>
          <pre>{`>>> agent("normalization")
'Quiz saved: 5 questions'`}</pre>
        </>
      );
    case 1:
      return (
        <>
          <h2>Step 7 searched for the wrong word</h2>
          <p>
            The code cut the topic to six letters, so “normalization” became “normal”. The search came back with notes
            on normal-priority processes, and step 8 wrote its questions from those.
          </p>
          <p className="caption">Step 7 in the recording:</p>
          <pre>
            {`search_notes

input
  `}
            <b className="wrong">&quot;normal&quot;</b>
            {`

output
  {"file": `}
            <b className="wrong">&quot;os_scheduling.md&quot;</b>
            {`,
   "match": "normal priority process"}`}
          </pre>
        </>
      );
    case 2:
      return (
        <>
          <h2>One line fixed, replayed from step 7</h2>
          <p>
            Steps 1 to 6 give the answers they gave the first time, which saves 1,290 tokens here. Steps 7 to 9 run for
            real. Now the first question asks which normal form removes partial dependency.
          </p>
          <pre className="change">
            <b className="wrong">{`- notes = search_notes(topic[:6])
`}</b>
            <b>{`+ notes = search_notes(topic)
`}</b>
            {`
r8.replay(
    lambda: agent("normalization"),
    source_trace_id="9f2c…",
    from_span_id="b71e…",
    live_tools=["search_notes",
                "save_quiz"],
)`}
          </pre>
          <p className="small after">The viewer fills in both ids for you.</p>
        </>
      );
    case 3:
      return (
        <>
          <h2>The good run becomes a test</h2>
          <p>
            All nine steps now come from the recording, so the test needs no API key and spends no tokens. If someone
            cuts the topic short again, it fails and names step 7.
          </p>
          <pre className="change">{`def test_quiz(reincarn8_cassette):
    run = reincarn8_cassette(
        lambda: agent("normalization"))
    assert "Quiz saved" in run.value`}</pre>
          <p className="caption near">What it says when the bug comes back:</p>
          <pre className="wrong">{`CassetteMismatch: the replay did not
follow the cassette (input_mismatch
at the tool "search_notes" call,
step 7 of 9)`}</pre>
        </>
      );
  }
}

function Arrow() {
  return (
    <svg className="arrow" viewBox="0 0 90 60" aria-hidden="true">
      <path d="M4 14C26 2 58 8 78 34M80 16 79 35 60 33" />
    </svg>
  );
}

/** What is written by hand under the tape at each key. */
function Notes({ part }: { part: Part }) {
  switch (part) {
    case 0:
      return (
        <div className="notes">
          <p className="pen aside">
            no error anywhere, but something
            <br />
            got tangled at step 7
          </p>
          <Arrow />
        </div>
      );
    case 1:
      return (
        <div className="notes">
          <p className="pen aside">
            it looked for “normal”,
            <br />
            not “normalization”
          </p>
          <Arrow />
        </div>
      );
    case 2:
      return (
        <div className="notes">
          <div className="to-6">
            <div className="brace" />
            <p className="pen">1 to 6 play back from the recording</p>
          </div>
          <div className="from-7">
            <div className="brace" />
            <p className="pen">7 to 9 run again, with your fix</p>
          </div>
        </div>
      );
    case 3:
      return (
        <div className="notes">
          <div className="all-9">
            <div className="brace" />
            <p className="pen">all nine play back, so CI can run it offline</p>
          </div>
        </div>
      );
  }
}

/** The headline, then the run on tape: four keys change the cassette, its story, the steps and the notes. */
function Hero({ mark }: { mark: string }) {
  const [part, setPart] = useState<Part>(0);
  return (
    <section className="hero">
      <div className="wrap">
        <h1>
          <span>Your AI agent broke at step 7.</span>
          <span>Rewind to step 7.</span>
        </h1>
        <div className="intro">
          <p>
            Reincarn8 records every LLM call and tool call your agent makes. Fix your code, press replay, and the steps
            before the bug come from the recording, so you don’t wait for them or pay for them twice.
          </p>
          <div>
            <div className="cmd">
              <code>{PIP_INSTALL}</code>
              <CopyKey text={PIP_INSTALL} label="Copy the install command">
                Copy
              </CopyKey>
            </div>
            <p className="small">Free and open source, for Python and TypeScript.</p>
          </div>
        </div>

        <div className="deck" id="run">
          <div>
            <Cassette label={LABELS[part]} mark={mark} />
            <div className="keys needs-js" role="group" aria-label="Demo controls">
              {KEYS.map(({ part: at, name, icon }) => (
                <button
                  key={at}
                  type="button"
                  className={at === (part + 1) % KEYS.length ? "key go" : "key"}
                  onClick={() => setPart(at)}
                  aria-pressed={at === part}
                >
                  <svg viewBox="0 0 18 18" aria-hidden="true">
                    {icon === null ? <circle cx="9" cy="9" r="7.5" /> : <path d={icon} />}
                  </svg>
                  <span>{name}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="say" aria-live="polite">
            <Story part={part} />
          </div>
        </div>
      </div>

      <div className="strip">
        <div className="wrap">
          <ol className="tape" aria-label="The nine steps of the run">
            {stepsAt(part).map((step) => (
              <li
                key={step.number}
                className={["cell", step.look, ...(step.tangled ? ["tied"] : [])].join(" ")}
                style={{ transitionDelay: `${step.delayMs}ms` }}
              >
                <span className="num">{step.number}</span>
                <span className="kind">{step.kind}</span>
                <span className="name">{step.name}</span>
                <span className="st">{step.status}</span>
                {step.tangled && <Knot />}
              </li>
            ))}
          </ol>
        </div>
      </div>
      <div className="wrap">
        <Notes part={part} />
      </div>
    </section>
  );
}

function Install() {
  return (
    <section className="install" id="install">
      <div className="wrap lead">
        <h2>Put it in your own agent</h2>
        <p className="side">These samples are Python. The TypeScript SDK does the same three things.</p>
      </div>

      <div className="band record">
        <div className="wrap">
          <h3 className="big">Record</h3>
          <p className="side">
            Wrap your LLM client and mark your tools. From then on every run is saved, step by step, on a server on your
            own machine. The bold lines are the ones you add.
          </p>
          <pre>
            <b>{`r8 = Reincarn8()
client = wrap_anthropic(
    Anthropic(), reincarn8=r8)

@r8.span(kind="tool")
`}</b>
            {`def search_notes(query): ...

`}
            <b>{`@r8.trace("quiz-agent")
`}</b>
            {`def agent(topic): ...`}
          </pre>
        </div>
      </div>
      <div className="band replay">
        <div className="wrap">
          <h3 className="big">Replay</h3>
          <p className="side">
            Open the run in the viewer and press “Replay from here” on a step. It writes the replay call with both ids
            filled in. A tool that would run with new input stays blocked until you list it in live_tools, so a replay
            won’t email anyone by accident.
          </p>
          <pre>{REPLAY_CALL}</pre>
        </div>
      </div>
      <div className="band test">
        <div className="wrap">
          <h3 className="big">Test</h3>
          <p className="side">
            Press “Make this a test” on a good run. You get a command that saves the run as a file, and a pytest test
            that replays it. Commit both and CI runs them offline.
          </p>
          <pre className="sh">{`python -m reincarn8 pull 9f2c… \\
-o tests/cassettes/test_agent/test_quiz.json

pytest`}</pre>
        </div>
      </div>
      <div className="works">
        <p className="wrap side">
          <b>Works with</b> the OpenAI, Anthropic and Gemini clients in Python and TypeScript. In Python it also records
          LangGraph, CrewAI, Pydantic AI and the OpenAI Agents SDK. In TypeScript, the Vercel AI SDK and Mastra.
        </p>
      </div>
    </section>
  );
}

function ClaudeCode() {
  return (
    <section className="claude" id="claude">
      <div className="wrap">
        <p className="ask">You can also ask Claude Code, in plain words:</p>
        <h2>“Why is my last quiz about operating systems?”</h2>
        <div className="talk">
          <div>
            <p className="says">Claude Code answers:</p>
            <p className="answer">
              Step 7 of that run searched your notes for “normal” instead of “normalization” and got os_scheduling.md.
              Step 8 wrote the quiz from that file. The topic is cut to six letters before the search. Remove the cut,
              then replay from step 7:
            </p>
            <pre>{REPLAY_CALL}</pre>
          </div>
          <div>
            <h3>Set it up once</h3>
            <p>
              This command adds the Reincarn8 MCP server. Claude Code can then read your runs, find the bad step and
              write the replay call. It can’t change your recordings.
            </p>
            <pre className="sh">
              claude mcp add --env REINCARN8_API_KEY=at_your_key <span>--transport stdio</span> reincarn8{" "}
              <span>-- npx -y @reincarn8/mcp</span>
            </pre>
            <CopyKey className="mcp" text={MCP_ADD} label="Copy the Claude Code command">
              Copy the command
            </CopyKey>
          </div>
        </div>
      </div>
    </section>
  );
}

const COMPARED = [
  { what: "See every LLM call and tool call", here: "Yes", others: "Yes" },
  {
    what: "Run again from the step that broke",
    here: "Yes, with earlier steps from the recording",
    others: "Usually the whole agent runs again",
  },
  {
    what: "Test a real run in CI with no API key",
    here: "Yes, in pytest or a TypeScript test runner",
    others: "Tests usually call the LLM",
  },
  { what: "Host it yourself", here: "One server and PostgreSQL", others: "Often several services" },
  { what: "Price", here: "Free, MIT licence", others: "Often a free tier, then a paid plan" },
];

function Fit() {
  return (
    <section className="for-you" id="fit">
      <div className="wrap">
        <div className="fit">
          <div>
            <h2>Get it if</h2>
            <p>
              your code calls OpenAI, Anthropic or Gemini, your agent uses tools such as a search, a database or email,
              and you want tests that don’t call the LLM.
            </p>
          </div>
          <div>
            <h2>Skip it for now if</h2>
            <p>
              you only chat with ChatGPT or Claude in their apps, or you want someone to host it for you. Reincarn8 runs
              on your own machine.
            </p>
          </div>
        </div>
        <table className="t">
          <thead>
            <tr>
              <th className="a" scope="col">
                Next to other tracing tools
              </th>
              <th className="r" scope="col">
                Reincarn8
              </th>
              <th className="o" scope="col">
                Most others
              </th>
            </tr>
          </thead>
          <tbody>
            {COMPARED.map(({ what, here, others }) => (
              <tr key={what}>
                <th className="a" scope="row">
                  {what}
                </th>
                <td className="r">{here}</td>
                <td className="o">{others}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Footer({ base, mark }: { base: string; mark: string }) {
  return (
    <footer>
      <div className="stripes" aria-hidden="true">
        <div />
        <div />
        <div />
        <div />
        <div />
      </div>
      <div className="wrap">
        <div className="end">
          <img src={mark} alt="" width="600" height="600" loading="lazy" />
          <div>
            <h2>Try it before you set anything up</h2>
            <p>The example needs no server and no API key, and takes about two minutes.</p>
            <div className="start">
              <a className="key go" href={EXAMPLE_URL}>
                Open the two-minute example
              </a>
              <div className="cmd">
                <code>{PIP_INSTALL}</code>
                <CopyKey text={PIP_INSTALL} label="Copy the install command">
                  Copy
                </CopyKey>
              </div>
            </div>
          </div>
        </div>
        <div className="foot">
          <p>
            Open source under the MIT licence. The quiz agent on this page and its numbers are an example.
          </p>
          <nav aria-label="Documentation">
            <a className="nav" href={docUrl("REPLAY.md")}>
              How replay works
            </a>
            <a className="nav" href={docUrl("TESTING.md")}>
              Runs as tests
            </a>
            <a className="nav" href={`${base}traces`}>
              Viewer demo
            </a>
          </nav>
          <nav aria-label="Packages">
            <a className="nav" href={REPO_URL}>
              Source on GitHub
            </a>
            <a className="nav" href="https://pypi.org/project/reincarn8/">
              Python on PyPI
            </a>
            <a className="nav" href="https://www.npmjs.com/package/@reincarn8/sdk">
              TypeScript on npm
            </a>
          </nav>
        </div>
      </div>
    </footer>
  );
}

/**
 * The demo site's first page, before the viewer's recorded runs. finish-demo.ts
 * renders it to a string and main.tsx hydrates that, so it reads nothing of the
 * browser while rendering. `base` is the site's sub-path, "/reincarn8/".
 */
export function Landing({ base }: { base: string }) {
  return (
    <div className="r8" id="top">
      <Header mark={base + MARK_SMALL} />
      <Hero mark={base + MARK_SMALL} />
      <Install />
      <ClaudeCode />
      <Fit />
      <Footer base={base} mark={base + MARK_LARGE} />
    </div>
  );
}
