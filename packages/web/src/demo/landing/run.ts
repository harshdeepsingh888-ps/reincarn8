/*
 * The example on the landing page: a quiz agent's nine steps, and the same
 * run at each of the demo's four keys. The run and its numbers are made up,
 * as the page's footer says.
 */

/** The keys, in order: the run played, stopped at step 7, fixed and replayed, kept as a test. */
export type Part = 0 | 1 | 2 | 3;

/** How a step looks on the tape; "bad" is the step that went wrong. */
export type Look = "plain" | "bad" | "recorded" | "live";

export interface Step {
  number: number;
  kind: "LLM" | "tool";
  name: string;
  status: string;
  look: Look;
  /** The tape is tangled here. */
  tangled: boolean;
  /** How long after the key its colour changes. */
  delayMs: number;
}

/** The step that searched for the wrong word, counted from 0. */
const WRONG = 6;

/** What a step with no tokens says about itself. */
const WORDS: Record<Look, string> = { plain: "ran", bad: "wrong word", recorded: "recorded", live: "live" };

/** Each step's name, and its tokens when it is an LLM call. */
function named(part: Part): ReadonlyArray<readonly [name: string, tokens?: string]> {
  return [
    ["Read the request", "310 tokens"],
    ["Plan the quiz", "420 tokens"],
    ["Find the class"],
    ["Get the syllabus"],
    ["Pick the topic", "560 tokens"],
    ["Check old quizzes"],
    ["Search the notes"],
    ["Write 5 questions", part < 2 ? "1,180 tokens" : "1,190 tokens"],
    ["Save the quiz"],
  ];
}

function lookOf(index: number, part: Part): Look {
  if (part === 3) return "recorded";
  if (part === 2) return index < WRONG ? "recorded" : "live";
  return index === WRONG && part === 1 ? "bad" : "plain";
}

function statusOf(look: Look, tokens: string | undefined): string {
  if (tokens === undefined || look === "recorded") return WORDS[look];
  return look === "live" ? `live, ${tokens}` : tokens;
}

/** The nine steps at a key. On the replay, the recorded ones come first and quickly, then the live ones. */
export function stepsAt(part: Part): Step[] {
  return named(part).map(([name, tokens], index) => {
    const look = lookOf(index, part);
    return {
      number: index + 1,
      kind: tokens === undefined ? "tool" : "LLM",
      name,
      status: statusOf(look, tokens),
      look,
      tangled: index === WRONG && part < 2,
      delayMs: part !== 2 ? 0 : index < WRONG ? index * 45 : 420 + (index - WRONG) * 220,
    };
  });
}

/** The cassette's label and reels at a key. */
export interface Label {
  got: string;
  /** The label says the quiz is wrong, in red. */
  wrong: boolean;
  total: string;
  /** For screen readers. */
  alt: string;
  /** The reels' turn, in degrees, and how full each is. */
  spin: number;
  left: number;
  right: number;
}

const ALT = "A cassette labelled Quiz agent. Asked: a quiz on database normalization.";
const ALT_WRONG = `${ALT} Got: a quiz on operating systems.`;
const ALT_RIGHT = `${ALT} Got: a quiz on databases.`;
const GOT_WRONG = "got: quiz on operating systems!";

export const LABELS: Record<Part, Label> = {
  0: { got: GOT_WRONG, wrong: true, total: "2,470 tokens", alt: ALT_WRONG, spin: 0, left: 0.55, right: 1.02 },
  1: { got: GOT_WRONG, wrong: true, total: "2,470 tokens", alt: ALT_WRONG, spin: -70, left: 0.68, right: 0.9 },
  2: {
    got: "got: quiz on databases, correct",
    wrong: false,
    total: "1,190 tokens",
    alt: ALT_RIGHT,
    spin: -790,
    left: 0.58,
    right: 1,
  },
  3: {
    got: "got: quiz on databases. keep this one",
    wrong: false,
    total: "0 tokens",
    alt: ALT_RIGHT,
    spin: -1150,
    left: 1.02,
    right: 0.55,
  },
};
