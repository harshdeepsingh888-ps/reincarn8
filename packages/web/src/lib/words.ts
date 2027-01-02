/** "1 run", "1,204 runs". */
export function amount(count: number, thing: string): string {
  return `${count.toLocaleString("en-US")} ${thing}${count === 1 ? "" : "s"}`;
}

const AND = new Intl.ListFormat("en-GB", { type: "conjunction" });

const OR = new Intl.ListFormat("en-GB", { type: "disjunction" });

/** "a", "a or b". */
export function oneOf(names: readonly string[]): string {
  return OR.format(names);
}

/** "a", "a and b", "a, b and c". */
export function listed(names: readonly string[]): string {
  return AND.format(names);
}
