import { ValidationError } from "../../shared/errors";
import type { JsonObject } from "../../shared/json";
import { isRecord, storable } from "../../shared/validation";

/** One score of a run, as it is sent. */
export interface NewScore {
  /** What was looked at, such as "right city". A run has one score of each name. */
  name: string;
  good: boolean;
  /** A number behind it, on whatever scale the sender uses; null without one. */
  value: number | null;
  /** Why; null without a reason. */
  note: string | null;
}

/** The score that the viewer's Good and Bad buttons give. It decides what the run is, whatever the others say. */
export const REVIEW = "review";

export const MAX_SCORE_NAME_LENGTH = 80;
export const MAX_NOTE_LENGTH = 2000;

const FIELDS: readonly string[] = ["name", "good", "value", "note"];

/** A problem with a score's name, or null. It is part of an address, and of one line in the viewer. */
function nameProblem(name: unknown): string | null {
  if (typeof name !== "string" || name.trim() === "") {
    return "name is required: what the score is about, such as \"right city\"";
  }
  if (name.trim().length > MAX_SCORE_NAME_LENGTH) {
    return `name must be at most ${MAX_SCORE_NAME_LENGTH} characters`;
  }
  return /\p{Cc}|\p{Surrogate}/u.test(name.trim()) ? "name must not contain line breaks or other control characters" : null;
}

/** Reads a score that was sent; throws, with every problem, when it is not one. */
export function readScore(body: unknown): NewScore {
  if (!isRecord(body)) {
    throw new ValidationError("Send a JSON object, with Content-Type: application/json");
  }
  const { name, good, value = null, note = null } = body;
  const problems: JsonObject[] = [];
  const problem = (field: string, message: string) => problems.push({ field, message });

  const wrongName = nameProblem(name);
  if (wrongName !== null) {
    problem("name", wrongName);
  }
  if (typeof good !== "boolean") {
    problem("good", "good is required: true or false");
  }
  if (value !== null && !(typeof value === "number" && Number.isFinite(value))) {
    problem("value", "value must be a number");
  }
  if (note !== null && typeof note !== "string") {
    problem("note", "note must be text");
  } else if (note !== null && note.trim().length > MAX_NOTE_LENGTH) {
    problem("note", `note must be at most ${MAX_NOTE_LENGTH} characters`);
  }
  for (const field of Object.keys(body).filter((key) => !FIELDS.includes(key))) {
    problem(field.slice(0, MAX_SCORE_NAME_LENGTH), `a score has ${FIELDS.slice(0, -1).join(", ")} and ${FIELDS.at(-1)}, and no other field`);
  }
  if (problems.length > 0) {
    throw new ValidationError(problems.map(({ message }) => message).join("; "), problems);
  }
  const text = storable((note as string | null) ?? "").trim();
  return { name: (name as string).trim(), good: good as boolean, value: value as number | null, note: text === "" ? null : text };
}
