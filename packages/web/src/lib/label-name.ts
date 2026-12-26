const LONGEST = 14;

/** What a page calls a person it speaks about. */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? "";
}

/** What a cassette's label calls a person: their first name, cut to what fits in handwriting. */
export function labelName(name: string): string {
  const first = [...firstName(name)];
  return first.length > LONGEST ? `${first.slice(0, LONGEST - 1).join("")}…` : first.join("");
}
