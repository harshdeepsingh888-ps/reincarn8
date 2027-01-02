import { Link } from "react-router";

import { useReadRunsAgain } from "../api/queries";
import type { TraceSummary } from "../api/types";
import { useConnection, useSignedIn } from "../connection/ConnectionProvider";
import { isSampleRun, sampleReplayOf } from "../lib/sample-runs";
import { diffPath } from "../lib/traces";
import { useAction } from "../lib/use-form";
import { FormProblem } from "./TextField";

/**
 * Runs the server makes for someone who has no agent at hand: what Reincarn8
 * shows of a run can be seen before anything is set up. They are in the
 * project like any other run, until someone deletes them.
 */

const linkClass = "font-medium underline";

/** Up to so many runs of its own, a project's list says where to start with the samples. */
const FEW_RUNS = 5;

const isOwn = ({ traceId }: TraceSummary) => !isSampleRun(traceId);

/** A sample's name, as a link unless it is deleted. */
function Named({ run, name }: { run: TraceSummary | undefined; name: string }) {
  return run === undefined ? (
    <span className="font-medium">{name}</span>
  ) : (
    <Link to={`/traces/${run.traceId}`} className={linkClass}>
      {name}
    </Link>
  );
}

/** For someone with an account. `onLoaded` for a page that does not show the runs itself. */
export function LoadSampleRuns({ onLoaded }: { onLoaded?: () => void }) {
  const person = useSignedIn();
  const { accountApi } = useConnection();
  const readAgain = useReadRunsAgain();
  const { busy, problem, run } = useAction();
  if (person === null) {
    return null;
  }
  return (
    <>
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          run(async () => {
            await accountApi.loadSampleRuns(person.project.id);
            onLoaded?.();
            await readAgain();
          })
        }
        className="key"
      >
        {busy ? "Loading…" : "Load sample runs"}
      </button>
      <FormProblem>{problem}</FormProblem>
    </>
  );
}

/** Under a list of a few runs, all of one's own: the samples show what those may not, such as a run that failed. */
export function OfferSampleRuns({ traces }: { traces: readonly TraceSummary[] }) {
  if (useSignedIn() === null || traces.length > FEW_RUNS || !traces.every(isOwn)) {
    return null;
  }
  return (
    <div className="mt-6 flex flex-col items-center gap-3 text-center text-base">
      <p className="max-w-[34em] text-gray-600 dark:text-gray-400">
        Want to see what Reincarn8 shows of a run that failed, and of its replay? Look around in four sample runs.
      </p>
      <LoadSampleRuns />
    </div>
  );
}

/** Over a list with sample runs in it: which to open first and why, until the project has more than a few runs of its own; and the way to be rid of them. */
export function SampleRunsNote({ traces }: { traces: readonly TraceSummary[] }) {
  const person = useSignedIn();
  const { accountApi } = useConnection();
  const readAgain = useReadRunsAgain();
  const { busy, problem, run } = useAction();
  const samples = traces.filter((trace) => !isOwn(trace));
  const own = traces.length - samples.length;
  if (person === null || samples.length === 0) {
    return null;
  }
  const failed = samples.find(({ traceId }) => sampleReplayOf(traceId) !== null);
  const replay = samples.find(({ replayOf }) => replayOf !== null && replayOf.traceId === failed?.traceId);
  const other = (name: string) => <Named run={samples.find((sample) => sample.name === name)} name={name} />;
  return (
    <section aria-label="About the sample runs" className="mb-4 space-y-2 rounded-lg bg-cyan px-4 py-3 text-sm text-ink [--ring:var(--color-ink)]">
      <p className="max-w-[52em] text-base leading-snug font-semibold">
        The runs whose names start with “sample-” are examples{own === 0 ? ", to look around in until your own agent sends one." : "."}
      </p>
      {own <= FEW_RUNS && (
        <>
          <p className="max-w-[60em]">
            <strong>Start here:</strong> <Named run={failed} name="sample-refund-agent" /> failed at issue_refund, but the mistake is one step
            before: the model took an amount in cents for euros. Its replay ran again from that step, with a better prompt
            {failed !== undefined && replay !== undefined && (
              <>
                :{" "}
                <Link to={diffPath(failed.traceId, replay.traceId)} className={linkClass}>
                  compare the two
                </Link>
              </>
            )}
            .
          </p>
          <ul aria-label="Other sample runs" className="space-y-1">
            <li>{other("sample-looping-agent")}: ended well, but searched for the same thing five times.</li>
            <li>{other("sample-research-agent")}: 17 steps, with models of three providers. See which of them cost the most.</li>
          </ul>
        </>
      )}
      <FormProblem>{problem}</FormProblem>
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          run(async () => {
            await accountApi.deleteSampleRuns(person.project.id);
            await readAgain();
          })
        }
        className="key"
      >
        {busy ? "Deleting…" : "Delete the samples"}
      </button>
    </section>
  );
}

/** Where a page says what to run with a run: that of a sample there is no agent to run. */
export function SampleRunHint({ traceId }: { traceId: string }) {
  const person = useSignedIn();
  const replay = sampleReplayOf(traceId);
  if (!isSampleRun(traceId)) {
    return null;
  }
  return (
    <p role="note" className="mb-3 rounded-md bg-cyan px-3 py-2.5 text-sm text-ink [--ring:var(--color-ink)]">
      <strong>This is a sample run.</strong> There is no agent of yours behind it to run this with. For a run of your own
      agent, it is what you would use.
      {person !== null && replay !== null && (
        <>
          {" "}
          The replay of this one is recorded already:{" "}
          <Link to={diffPath(traceId, replay)} className={linkClass}>
            compare the two
          </Link>
          .
        </>
      )}
    </p>
  );
}
