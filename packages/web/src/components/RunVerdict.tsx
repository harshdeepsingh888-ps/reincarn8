import { useEffect, useId, useRef, useState, type RefObject } from "react";

import { useScores, useSetScores } from "../api/queries";
import type { Score, TraceSummary } from "../api/types";
import { useConnection, useSignedIn } from "../connection/ConnectionProvider";
import { MAX_NOTE_LENGTH, REVIEW } from "../lib/scores";
import { useAction } from "../lib/use-form";
import { amount } from "../lib/words";
import { Ago } from "./Ago";
import { ErrorState } from "./ErrorState";
import { ScoreBadge, Thumb } from "./ScoreBadge";
import { FormProblem } from "./TextField";

/**
 * Whether a run was good, on its page: a person says so with Good or Bad and
 * a note, and programs with scores of their own. The buttons are beside the
 * run's name, and the rest is under it.
 */
export interface Verdict {
  /** What the list says it is, until the scores themselves are here. */
  score: TraceSummary["score"];
  /** Whether whoever looks can say what they think: a person with an account, on a server that keeps scores. */
  canSay: boolean;
  review: Score | null;
  /** Of programs. */
  others: Score[];
  busy: boolean;
  problem: string | null;
  /** Whether the note is being written. */
  noting: boolean;
  setNoting(noting: boolean): void;
  say(good: boolean): void;
  /** The note as it is now; null for none. */
  note(text: string | null): void;
  takeBack(): void;
  /** Reads the scores again, where there are some. */
  refresh(): void;
  /** That the scores could not be read. */
  error: unknown;
  retry(): void;
  buttonsRef: RefObject<HTMLDivElement | null>;
  noteButtonRef: RefObject<HTMLButtonElement | null>;
}

export function useVerdict(trace: TraceSummary, shown: boolean): Verdict {
  const person = useSignedIn();
  const { accountApi } = useConnection();
  const scored = shown && trace.score != null;
  const scores = useScores(trace.traceId, { enabled: scored });
  const setScores = useSetScores(trace.traceId);
  const { busy: sending, problem, run } = useAction();
  // What is there is not overwritten unseen.
  const busy = sending || (scored && scores.data === undefined);
  const [noting, setNoting] = useState(false);
  const buttonsRef = useRef<HTMLDivElement>(null);
  const noteButtonRef = useRef<HTMLButtonElement>(null);
  /** The button that had the focus is gone: where it goes, once that is there. */
  const [focus, setFocus] = useState<"buttons" | "note" | null>(null);
  useEffect(() => {
    if (focus !== null) {
      (focus === "note" ? noteButtonRef.current : buttonsRef.current?.querySelector("button"))?.focus();
      setFocus(null);
    }
  }, [focus]);

  const review = scores.data?.find(({ name }) => name === REVIEW) ?? null;
  const change = (send: (projectId: string) => Promise<Score[]>, then: () => void) => {
    if (person !== null) {
      run(async () => {
        setScores(await send(person.project.id));
        then();
      });
    }
  };
  const give = (good: boolean, note: string | null, then: () => void) =>
    change((projectId) => accountApi.review(projectId, trace.traceId, { good, note }), then);

  return {
    score: trace.score,
    canSay: shown && person !== null && trace.score !== undefined,
    review,
    others: scores.data?.filter(({ name }) => name !== REVIEW) ?? [],
    busy,
    problem,
    noting: noting && review !== null,
    setNoting(next) {
      setNoting(next);
      setFocus(next ? null : "note");
    },
    say(good) {
      if (busy || review?.good === good) {
        return;
      }
      // Someone else's words were about what they thought. Their own stay, to be changed: they said the opposite.
      const note = review !== null && review.by === person?.user.name ? review.note : null;
      // A bad run is worth a word on what was wrong, while it is known.
      give(good, note, () => setNoting(!good || note !== null));
    },
    note(text) {
      if (review !== null) {
        give(review.good, text, () => {
          setNoting(false);
          setFocus("note");
        });
      }
    },
    takeBack: () =>
      change(
        (projectId) => accountApi.takeReviewBack(projectId, trace.traceId),
        () => {
          setNoting(false);
          setFocus("buttons");
        },
      ),
    refresh() {
      if (scored) {
        void scores.refetch();
      }
    },
    error: scores.data === undefined ? scores.error : null,
    retry: () => void scores.refetch(),
    buttonsRef,
    noteButtonRef,
  };
}

/** Beside the run's name: Good and Bad to choose, or for someone without an account what the run is. */
export function VerdictButtons({ verdict: { canSay, score, review, busy, say, buttonsRef } }: { verdict: Verdict }) {
  if (!canSay) {
    return score == null ? null : <ScoreBadge score={score} />;
  }
  return (
    <div ref={buttonsRef} role="group" aria-label="Was this run good?" className="segments">
      {[true, false].map((good) => (
        <button
          key={String(good)}
          type="button"
          aria-pressed={review?.good === good}
          aria-disabled={busy}
          title={good ? "Say that this run did what it should" : "Say that something was wrong with this run, whatever its status"}
          onClick={() => say(good)}
          className="segment inline-flex items-center gap-1.5"
        >
          <Thumb down={!good} />
          {good ? "Good" : "Bad"}
        </button>
      ))}
    </div>
  );
}

const linkClass = "text-indigo-600 underline dark:text-indigo-400";

/** Under the run's name: who said what, and the scores of programs. Nothing for a run without any. */
export function VerdictDetails({ verdict }: { verdict: Verdict }) {
  const { canSay, review, others, noting, problem, error, retry, busy, setNoting, takeBack, noteButtonRef } = verdict;
  if (error != null) {
    return <ErrorState title="Could not load what was said about this run" error={error} what="This run" onRetry={retry} />;
  }
  if (review === null && others.length === 0 && problem === null) {
    return null;
  }
  return (
    <div className="flex flex-col gap-2 text-sm">
      {review !== null && noting && <NoteForm review={review} verdict={verdict} />}
      {review !== null && !noting && (
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <p className="max-h-24 max-w-[75ch] overflow-auto whitespace-pre-line wrap-anywhere">
            <b>{review.good ? "Good" : "Bad"}</b>
            {review.by !== null && `, says ${review.by}`}, <Ago time={review.at} />
            {review.note === null ? "." : `: ${review.note}`}
          </p>
          {canSay && (
            <p className="flex gap-x-4">
              <button ref={noteButtonRef} type="button" onClick={() => setNoting(true)} className={linkClass}>
                {review.note === null ? "Add a note" : "Edit the note"}
              </button>
              <button type="button" aria-disabled={busy} onClick={takeBack} className={linkClass}>
                Take it back
              </button>
            </p>
          )}
        </div>
      )}
      <FormProblem>{problem}</FormProblem>
      {others.length > 0 && <OtherScores scores={others} />}
    </div>
  );
}

function NoteForm({ review, verdict: { busy, note, setNoting } }: { review: Score; verdict: Verdict }) {
  const id = useId();
  const [text, setText] = useState(review.note ?? "");
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        note(text.trim() === "" ? null : text.trim());
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          setNoting(false);
        } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          event.currentTarget.requestSubmit();
        }
      }}
    >
      <div className="flex w-full min-w-0 flex-col gap-1 sm:w-[520px]">
        <label htmlFor={id} className="font-semibold">
          {review.good ? "Marked as good. What was good about it?" : "Marked as bad. What was wrong?"}
        </label>
        <textarea
          id={id}
          rows={2}
          value={text}
          maxLength={MAX_NOTE_LENGTH}
          autoFocus
          onChange={(event) => setText(event.target.value)}
          className="w-full rounded-md border border-gray-500 bg-white px-3 py-1.5 text-base sm:text-sm dark:bg-gray-900"
        />
      </div>
      <button type="submit" aria-disabled={busy} className="key go">
        {busy ? "Saving…" : "Save the note"}
      </button>
      <button type="button" onClick={() => setNoting(false)} className="key">
        {review.note === null ? "No note" : "Cancel"}
      </button>
    </form>
  );
}

/** What programs say, closed until someone wants to know: there can be 20 of them, each with a long note. */
function OtherScores({ scores }: { scores: readonly Score[] }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const bad = scores.filter(({ good }) => !good).length;
  return (
    <div>
      <button type="button" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((current) => !current)} className="key">
        <span aria-hidden="true">{open ? "▾ " : "▸ "}</span>
        {amount(scores.length, "score")} from code{bad > 0 && `, ${bad} bad`}
      </button>
      {open && (
        <ul
          id={listId}
          aria-label="Scores from code"
          className="mt-2 max-h-48 divide-y divide-gray-100 overflow-auto rounded-lg border border-gray-200 dark:divide-gray-800 dark:border-gray-800"
        >
          {[...scores]
            .sort((a, b) => Number(a.good) - Number(b.good))
            .map(({ name, good, value, note, at }) => (
              <li key={name} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-1.5">
                <ScoreBadge score={good ? "good" : "bad"} />
                <b className="wrap-anywhere">{name}</b>
                {value !== null && <code className="text-xs">{Number(value.toPrecision(4))}</code>}
                <span className="ml-auto text-xs text-gray-600 dark:text-gray-400">
                  <Ago time={at} />
                </span>
                {note !== null && <p className="w-full whitespace-pre-line wrap-anywhere text-gray-600 dark:text-gray-400">{note}</p>}
              </li>
            ))}
        </ul>
      )}
    </div>
  );
}
