import { useEffect, useState } from "react";

import { Cassette } from "../../components/Cassette";
import { APP_URL } from "../../lib/site";
import { askUntilAwake } from "./ask-until-awake";
import { Header, MARK_SMALL } from "./Site";

/** A server that is awake answers sooner than this, and nobody needs to read that it slept. */
const SAY_IT_SLEEPS_MS = 1_500;

const SAYS = {
  opening: { title: "Opening Reincarn8", text: "One moment." },
  waking: {
    title: "The server is waking up",
    text: "It sleeps when nobody uses it. Waking up takes about half a minute, sometimes more. This page goes on by itself.",
  },
  silent: {
    title: "The server does not answer",
    text: "It had two minutes to wake up. Your runs are safe: they are in the database, not on the server.",
  },
};

/**
 * Where Sign in leads: the hosted app, once it is awake. Until then a visitor
 * would get its host's error page. `go` opens the app in place of this page,
 * so that Back leads to the page before.
 */
export function Open({ base, go = () => window.location.replace(APP_URL) }: { base: string; go?: () => void }) {
  const [state, setState] = useState<keyof typeof SAYS>("opening");
  /** How often the visitor has asked for another two minutes. */
  const [round, setRound] = useState(0);

  useEffect(() => {
    const slow = setTimeout(() => setState("waking"), SAY_IT_SLEEPS_MS);
    const stop = askUntilAwake(go, () => setState("silent"));
    return () => {
      clearTimeout(slow);
      stop();
    };
    // Only a new round starts over: `go` is another function on every render.
  }, [round]);

  return (
    <div className="r8 open" id="top">
      <Header base={base} page="open" />
      <main className="wrap">
        <div>
          <div role="status">
            <h1>{SAYS[state].title}</h1>
            <p>{SAYS[state].text}</p>
          </div>
          {state === "silent" && (
            <button
              type="button"
              className="key go"
              onClick={() => {
                setState("opening");
                setRound(round + 1);
              }}
            >
              Try again
            </button>
          )}
          <p className="small">
            Nothing happens? <a href={APP_URL}>Open Reincarn8 yourself</a>
          </p>
        </div>
        <div className={state === "silent" ? "picture" : "picture turning"}>
          <Cassette lines={["Your runs", "as you left them", ""]} print={[new URL(APP_URL).host, ""]} mark={base + MARK_SMALL} />
        </div>
      </main>
    </div>
  );
}
