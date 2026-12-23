/**
 * The SDKs' call labels (packages/sdk/src/replay/messages.ts callLabel, and
 * call_label in Python), as their stopped line names calls. Kept in step by
 * call-label.test.ts, which runs the call_label cases of
 * fixtures/contract/replay-messages.json.
 */

/** 1st, 2nd, 3rd, 4th, ..., 11th to 13th, 21st. */
export function ordinal(n: number): string {
  const lastTwo = n % 100;
  const suffix = lastTwo >= 11 && lastTwo <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
}

/** `the tool "get_weather"`, or `the 3rd tool "get_weather"`: `nth` counts calls of that kind and name. */
export function callLabel(kind: string, name: string, nth: number): string {
  const quoted = JSON.stringify(name);
  return nth >= 2 ? `the ${ordinal(nth)} ${kind} ${quoted}` : `the ${kind} ${quoted}`;
}
