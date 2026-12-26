const LONGEST = 14;

/** What a cassette's label calls a person: their first name, cut to what fits in handwriting. */
export function labelName(name: string): string {
  const first = [...(name.trim().split(/\s+/)[0] ?? "")];
  return first.length > LONGEST ? `${first.slice(0, LONGEST - 1).join("")}…` : first.join("");
}
