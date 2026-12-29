/** "1 run", "1,204 runs". */
export function amount(count: number, thing: string): string {
  return `${count.toLocaleString("en-US")} ${thing}${count === 1 ? "" : "s"}`;
}

const AND = new Intl.ListFormat("en-GB", { type: "conjunction" });

/** "a", "a and b", "a, b and c". */
export function listed(names: readonly string[]): string {
  return AND.format(names);
}
