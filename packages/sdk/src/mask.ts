import type { Report } from "./report";

/**
 * Hides secrets and personal data before anything is recorded. The mask runs
 * on what a span holds, never on what the agent, its tools or the model get.
 *
 * It runs on a call's input when the call starts, so a replay compares masked
 * with masked: the same mask must be set when recording and when replaying,
 * and masking a masked text again must change nothing (a replay serves the
 * masked output, which comes back as part of the next call's input).
 */

/**
 * Returns the text to record in place of `text`. `path` holds the property
 * names that lead to it, outermost first: ["messages", "content"]. Called for
 * each string, for each number (as text), and for each object key that is not
 * a plain name, such as an email address or an API key.
 */
export type Mask = (text: string, path: readonly string[]) => string;

export interface CreateMaskOptions {
  /**
   * API keys, tokens, private keys, passwords in URLs, and any value named
   * like one: password, apiKey, client_secret, Authorization. Default true.
   */
  secrets?: boolean;
  /** Payment card numbers, 13 to 19 digits that pass the card checksum. Default true. */
  cardNumbers?: boolean;
  /** Email addresses. Default false: agents often look things up by them. */
  emails?: boolean;
  /** Other property names whose value to hide, with all it contains. Case, "_" and "-" do not matter. */
  keys?: readonly string[];
  /** Anything else to hide: every match of each. */
  patterns?: readonly RegExp[];
}

export const MASKED = "[masked]";
const MASKED_CARD = "[masked card]";
const MASKED_EMAIL = "[masked email]";
/** Recorded in place of a text the mask could not handle: never the text itself. */
export const MASK_FAILED = "[mask failed]";

const PLACEHOLDER = /\[mask(?:ed(?: card| email)?| failed)\]/g;
/** Of the longest placeholder. */
const PLACEHOLDER_LENGTH = 14;

/** A bound for patterns that go on matching what is left. */
const MAX_PASSES = 4;

/** An object key that names a field: no space, no "@", and no digits in a long one, which could be a secret. */
const PLAIN_KEY = /^[A-Za-z_$](?:[A-Za-z_$.-]{0,63}|[A-Za-z0-9_$.-]{0,15})$/;

export function maskKey(key: string, path: readonly string[], mask: Mask): string {
  return PLAIN_KEY.test(key) ? key : mask(key, path);
}

/** A key not yet in `target`: two keys can be masked to the same text. */
export function freeKey(target: object | ReadonlySet<string>, key: string): string {
  const taken = (name: string) =>
    target instanceof Set ? target.has(name) : Object.prototype.hasOwnProperty.call(target, name);
  let free = key;
  for (let copy = 2; taken(free); copy += 1) {
    free = `${key} (${copy})`;
  }
  return free;
}

// Text in a span is often JSON in a string, so a match can follow an escape:
// in "one\nsk-..." the character before "sk-" is the letter n.
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[bfnrt])|(?<=\\u[0-9A-Fa-f]{4}))`;

// Lengths are bounded wherever a pattern can begin at every character of a
// long string: an unbounded one takes quadratic time on a base64 image.
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g;
const URL_PASSWORD = /([A-Za-z][A-Za-z0-9+.-]{0,20}:\/\/[^\s:@/"'\\]{0,256}:)[^\s@/"'\\]{1,512}@/g;
const BEARER = new RegExp(START + String.raw`(Bearer|Basic)(\s{1,4})(?=[^\s"'\\]{0,512}[0-9])[A-Za-z0-9._~+/=-]{12,}`, "gi");
const KNOWN_KEYS = new RegExp(
  START +
    "(?:" +
    [
      "sk-[A-Za-z0-9_-]{16,}", // OpenAI, Anthropic, OpenRouter, Langfuse
      "(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9+/=]{16,}", // Stripe
      "gh[oprsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}",
      "(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])",
      "AIza[A-Za-z0-9_-]{30,}",
      "xox[abeoprs]-[A-Za-z0-9-]{10,}",
      "(?:hf|gsk|npm)_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{30,}",
      "at_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])", // Reincarn8
      String.raw`eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?`, // JSON Web Tokens
    ].join("|") +
    ")",
  "g",
);
const CARD = /(?<![0-9.])[0-9](?:[ -]?[0-9]){12,18}(?![0-9])/g;
const CARD_ISSUER = /^(?:4|5[1-5]|2[2-7]|3[47]|3[068]|6)/;
const EMAIL =
  /(\\u[0-9A-Fa-f]{4}|\\[bfnrt])?[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?![A-Za-z0-9])/g;

/** Names of secrets, normalized: a property whose name ends with one holds a secret (OPENAI_API_KEY, db_password). */
const SECRET_NAMES = [
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "secretkey",
  "apikey",
  "accesskey",
  "privatekey",
  "accesstoken",
  "refreshtoken",
  "authtoken",
  "sessiontoken",
  "idtoken",
  "bearertoken",
  "authorization",
  "cookie",
];
/** The same names as they appear in text: `api_key=...`, `"apiKey": "..."`. */
const SECRET_NAMES_IN_TEXT =
  "passwords?|passwd|pwd|passphrase|secret(?:[_-]?key)?|api[_-]?key|access[_-]?key|private[_-]?key|" +
  "(?:access|refresh|auth|session|id|bearer)[_-]?token";

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[_\s-]/g, "");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * `name = value`, `name: value` and `"name": "value"`, the quotes escaped any
 * number of times (JSON inside JSON). A quoted value ends at the same quote,
 * unescaped, or where the text was cut.
 */
function namedValue(names: string): RegExp {
  return new RegExp(
    String.raw`(${names})(\\*["'])?(\s{0,8}(?::|=(?!=))\s{0,8})(?:(\\*["'])([\s\S]*?)(?:(?<!\\)\4|$)|([^\s"'\`,;&{}()<>[\]\\]+))`,
    "gi",
  );
}

function maskNamedValues(text: string, pattern: RegExp): string {
  return text.replace(
    pattern,
    (
      match: string,
      name: string,
      nameQuote: string | undefined,
      separator: string,
      quote: string | undefined,
      quoted: string | undefined,
      bare: string | undefined,
    ) => {
      const before = name + (nameQuote ?? "") + separator;
      if (quote !== undefined) {
        return quoted === "" ? match : before + quote + MASKED + quote;
      }
      if (bare === "null" || bare === "true" || bare === "false") {
        return match;
      }
      // In JSON, a number: what replaces it needs the quotes a number has not.
      const added = nameQuote ?? "";
      return before + added + MASKED + added;
    },
  );
}

/** Whether text.slice(start, end) is a placeholder, or part of one. */
function inPlaceholder(text: string, start: number, end: number): boolean {
  if (end - start > PLACEHOLDER_LENGTH) {
    return false;
  }
  const from = Math.max(0, start - PLACEHOLDER_LENGTH);
  for (const found of text.slice(from, end + PLACEHOLDER_LENGTH).matchAll(PLACEHOLDER)) {
    const at = from + found.index;
    if (at <= start && end <= at + found[0].length) {
      return true;
    }
  }
  return false;
}

/** A loose pattern, such as [a-z] or [0-9]*, must not mask its own placeholders over and over, nor the nothing between two characters. */
function maskPattern(text: string, pattern: RegExp): string {
  return text.replace(pattern, (match: string, ...groups: unknown[]) => {
    const start = groups.find((group) => typeof group === "number") as number;
    return match === "" || inPlaceholder(text, start, start + match.length) ? match : MASKED;
  });
}

/** In valid JSON: a string, a number, or a bracket or comma. */
const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|-?[0-9][0-9.eE+-]*|[{}[\],]/g;

/** Text as a JSON string, with other than ASCII characters escaped if `token` has them so, as Python writes JSON. */
function quoteLike(token: string, text: string): string {
  const quoted = JSON.stringify(text);
  return /\\u[0-9A-Fa-f]{4}/.test(token) && !/[^\x00-\x7f]/.test(token)
    ? quoted.replace(/[^\x00-\x7f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)
    : quoted;
}

/** Luhn's checksum, which every payment card number passes and one other number in ten does. */
function isCardNumber(text: string): boolean {
  const digits = text.replace(/[ -]/g, "");
  if (!CARD_ISSUER.test(digits)) {
    return false;
  }
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    const digit = Number(digits[digits.length - 1 - index]);
    const doubled = index % 2 === 1 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

/**
 * A mask for the usual secrets, and for what else you name. It finds what has
 * a known form or a telling name; it cannot know that a sentence is private.
 */
export function createMask(options: CreateMaskOptions = {}): Mask {
  const secrets = options.secrets !== false;
  const cards = options.cardNumbers !== false;
  const emails = options.emails === true;
  const names = new Set((options.keys ?? []).map(normalizeName).filter((name) => name !== ""));
  const patterns = (options.patterns ?? []).map(
    (pattern) => new RegExp(pattern.source, pattern.flags.replace("y", "").replace("g", "") + "g"),
  );

  const namedInText = [
    ...(secrets ? [namedValue(SECRET_NAMES_IN_TEXT)] : []),
    ...(names.size > 0
      ? [
          namedValue(
            START +
              "(?:" +
              (options.keys ?? [])
                .map((key) => key.split(/[_\s-]+/).filter((word) => word !== "").map(escapeRegExp).join(String.raw`[_\s-]?`))
                .filter((name) => name !== "")
                .join("|") +
              ")",
          ),
        ]
      : []),
  ];

  const hiddenNames = new Map<string, boolean>();
  const isHidden = (name: string): boolean => {
    let hidden = hiddenNames.get(name);
    if (hidden === undefined) {
      const normalized = normalizeName(name);
      hidden =
        names.has(normalized) ||
        names.has(normalized.slice(normalized.lastIndexOf(".") + 1)) ||
        (secrets && SECRET_NAMES.some((secret) => normalized.endsWith(secret)));
      if (hiddenNames.size < 10_000) {
        hiddenNames.set(name, hidden);
      }
    }
    return hidden;
  };
  /** Under "properties", a name is one a JSON Schema describes, as each tool's parameters do: it holds no value. */
  const underHiddenName = (path: readonly string[]): boolean =>
    path.some((name, index) => isHidden(name) && path[index - 1] !== "properties");

  const maskOnce = (text: string): string => {
    let masked = text;
    if (secrets) {
      masked = masked.replace(PRIVATE_KEY, MASKED);
      if (masked.includes("://")) {
        masked = masked.replace(URL_PASSWORD, `$1${MASKED}@`);
      }
    }
    for (const pattern of namedInText) {
      masked = maskNamedValues(masked, pattern);
    }
    if (secrets) {
      masked = masked.replace(BEARER, `$1$2${MASKED}`).replace(KNOWN_KEYS, MASKED);
    }
    if (cards) {
      masked = masked.replace(CARD, (match) => (isCardNumber(match) ? MASKED_CARD : match));
    }
    if (emails && masked.includes("@")) {
      masked = masked.replace(EMAIL, (_match, escape: string | undefined) => (escape ?? "") + MASKED_EMAIL);
    }
    for (const pattern of patterns) {
      masked = maskPattern(masked, pattern);
    }
    return masked;
  };

  /** Until nothing changes: hiding one text can show where the next begins, and a replay masks what is left again. */
  const maskText = (text: string): string => {
    let before = text;
    let masked = maskOnce(before);
    for (let pass = 0; pass < MAX_PASSES && masked !== before; pass += 1) {
      before = masked;
      masked = maskOnce(before);
    }
    return masked;
  };

  /**
   * JSON in a string, as a tool call's arguments are: masked value by value.
   * Only the masked values are written anew. The rest keeps its spaces, order
   * and escapes: in a replay the same call has the masked values to begin
   * with, and its text must come out the same. Undefined if it is not JSON.
   */
  const maskJson = (text: string, path: readonly string[]): string | undefined => {
    if (!/^\s*(?:\{[\s\S]*\}|\[[\s\S]*\])\s*$/.test(text)) {
      return undefined;
    }
    try {
      JSON.parse(text);
    } catch {
      return undefined;
    }
    const names = [...path];
    /** For each object or array around the token: an object's keys so far, and whether a name of it is in names. */
    const open: Array<{ keys: Set<string> | undefined; named: boolean }> = [];
    return text.replace(JSON_TOKEN, (token) => {
      const around = open[open.length - 1];
      if (token === "{" || token === "[") {
        open.push({ keys: token === "{" ? new Set() : undefined, named: false });
        return token;
      }
      if (token === "}" || token === "]" || token === ",") {
        if (around?.named === true) {
          names.pop();
          around.named = false;
        }
        if (token !== ",") {
          open.pop();
        }
        return token;
      }
      const value = String(JSON.parse(token));
      if (around?.keys !== undefined && !around.named) {
        const maskedKey = maskKey(value, names, mask);
        const key = maskedKey === value ? value : freeKey(around.keys, maskedKey);
        around.keys.add(key);
        around.named = true;
        names.push(value);
        return key === value ? token : quoteLike(token, key);
      }
      const masked = mask(value, names);
      return masked === value ? token : quoteLike(token, masked);
    });
  };

  const mask: Mask = (text, path) => {
    if (text === "") {
      return text;
    }
    return underHiddenName(path) ? MASKED : (maskJson(text, path) ?? maskText(text));
  };
  return mask;
}

/**
 * The mask option as the SDK calls it: it never throws, and hides a text the
 * given mask fails on. An option that is not a function hides everything: who
 * passed it meant to hide something.
 */
export function resolveMask(option: unknown, report: Report): Mask | undefined {
  if (option === undefined) {
    return undefined;
  }
  if (typeof option !== "function") {
    report("invalid_option", `mask must be a function, such as createMask() returns; every text is recorded as ${MASK_FAILED}`);
    return () => MASK_FAILED;
  }
  return (text, path) => {
    try {
      const masked: unknown = (option as Mask)(text, path);
      if (typeof masked === "string") {
        return masked;
      }
      if (typeof (masked as Promise<unknown> | undefined)?.then === "function") {
        void (masked as Promise<unknown>).then(undefined, () => {});
      }
      report("mask_failed", `mask must return a string, and not a promise; the text is recorded as ${MASK_FAILED}`);
    } catch (error) {
      report("mask_failed", `mask threw; the text is recorded as ${MASK_FAILED}`, error);
    }
    return MASK_FAILED;
  };
}
