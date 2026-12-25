import { StringDecoder } from "node:string_decoder";

/** One part of an answer, such as a span's input: its title and its text. */
export interface Section {
  title: string;
  text: string;
}

const count = (value: number) => value.toLocaleString("en-US");

/** The start of `text` in at most `bytes` bytes of UTF-8, never half a character. */
function startOf(text: string, bytes: number): string {
  return new StringDecoder("utf8").write(Buffer.from(text, "utf8").subarray(0, bytes));
}

/**
 * How many bytes each section gets of `budget`: all it needs when that is
 * less than an equal share, and what those leave is shared by the others.
 * So a large input does not push out a short error.
 */
function shares(sizes: readonly number[], budget: number): number[] {
  const given = sizes.map(() => 0);
  let left = budget;
  const smallestFirst = sizes.map((size, index) => ({ size, index })).sort((a, b) => a.size - b.size);
  smallestFirst.forEach(({ size, index }, position) => {
    const share = Math.min(size, Math.floor(left / (sizes.length - position)));
    given[index] = share;
    left -= share;
  });
  return given;
}

/** The sections one after another, their texts in at most `budget` bytes together. Each cut one says how much is shown. */
export function fitSections(sections: readonly Section[], budget: number): string {
  const sizes = sections.map(({ text }) => Buffer.byteLength(text, "utf8"));
  const given = shares(sizes, budget);
  return sections
    .map(({ title, text }, index) => {
      const size = sizes[index] ?? 0;
      const shown = given[index] ?? 0;
      return size <= shown
        ? `${title}:\n${text}`
        : `${title} (cut: the first ${count(shown)} of ${count(size)} bytes):\n${startOf(text, shown)}`;
    })
    .join("\n\n");
}

/** As many of the first lines as fit in `budget` bytes, at least one. */
export function fitLines(lines: readonly string[], budget: number): string[] {
  let used = 0;
  const end = lines.findIndex((line) => {
    used += Buffer.byteLength(line, "utf8") + 1;
    return used > budget;
  });
  return end === -1 ? [...lines] : lines.slice(0, Math.max(1, end));
}

/** A recorded name on one line: a line break in it would look like another entry. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
