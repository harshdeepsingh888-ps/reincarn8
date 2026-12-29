import { NotFoundError, ValidationError } from "../../shared/errors";
import { isRecord, isUuid } from "../../shared/validation";

/** What a form sent, checked. A field that is wrong is named, so the form can say so beside it. */

export const MAX_NAME_LENGTH = 80;
export const MAX_EMAIL_LENGTH = 254;
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 200;

type FieldParser = (value: unknown) => { value: string } | { problem: string };

const name: FieldParser = (value) => {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") {
    return { problem: "Enter a name." };
  }
  if (text.length > MAX_NAME_LENGTH) {
    return { problem: `Use at most ${MAX_NAME_LENGTH} characters.` };
  }
  return /\p{Cc}/u.test(text) ? { problem: "Leave out line breaks and other control characters." } : { value: text };
};

/** ASCII only, with something on each side of one @: it is never sent to, only typed again. */
const EMAIL = /^[\x21-\x3f\x41-\x7e]+@[\x21-\x3f\x41-\x7e]+$/;

const email: FieldParser = (value) => {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return text.length <= MAX_EMAIL_LENGTH && EMAIL.test(text)
    ? { value: text }
    : { problem: "Enter an email address, such as asha@example.com." };
};

/** A new password. No rule on its characters: length is what makes one hard to guess. */
const newPassword: FieldParser = (value) => {
  const text = typeof value === "string" ? value : "";
  if ([...text].length < MIN_PASSWORD_LENGTH) {
    return { problem: `Use at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  if (text.length > MAX_PASSWORD_LENGTH) {
    return { problem: `Use at most ${MAX_PASSWORD_LENGTH} characters.` };
  }
  return new Set(text).size < 4 ? { problem: "Use more different characters: this one repeats the same few." } : { value: text };
};

/** Something the person has already: compared, never stored. */
const existing =
  (problem: string): FieldParser =>
  (value) =>
    typeof value === "string" && value !== "" && value.length <= MAX_PASSWORD_LENGTH ? { value } : { problem };

export const fields = {
  name,
  email,
  newPassword,
  password: existing("Enter your password."),
  currentPassword: existing("Enter your current password."),
  code: existing("Enter the setup code from the server's log."),
  token: existing("The link is not complete. Open it again, or ask for a new one."),
} satisfies Record<string, FieldParser>;

/** A 400 about one field, in the shape parseForm's own have. */
export function fieldError(field: string, message: string): ValidationError {
  return new ValidationError(message, [{ field, message }]);
}

/**
 * The body as exactly the fields of `shape`: every one there and right, and
 * nothing else. All the problems come at once.
 */
export function parseForm<const Shape extends Record<string, FieldParser>>(
  body: unknown,
  shape: Shape,
): { [Field in keyof Shape]: string } {
  if (!isRecord(body)) {
    throw new ValidationError("Send a JSON object, with Content-Type: application/json");
  }
  const problems: Array<{ field: string; message: string }> = [];
  const values: Record<string, string> = {};
  for (const [field, parse] of Object.entries(shape)) {
    const result = parse(Object.hasOwn(body, field) ? body[field] : undefined);
    if ("problem" in result) {
      problems.push({ field, message: result.problem });
    } else {
      values[field] = result.value;
    }
  }
  if (Object.keys(body).some((field) => !Object.hasOwn(shape, field))) {
    // Not named: a misspelt field could hold a password.
    throw new ValidationError(`Send only these fields: ${Object.keys(shape).join(", ")}`);
  }
  if (problems.length > 0) {
    throw new ValidationError(problems.map(({ message }) => message).join(" "), problems);
  }
  return values as { [Field in keyof Shape]: string };
}

/** An id from the path, or a 404: what is not a UUID is no id of ours. */
export function idIn(value: unknown, message: string): string {
  if (!isUuid(value)) {
    throw new NotFoundError(message);
  }
  return value;
}
