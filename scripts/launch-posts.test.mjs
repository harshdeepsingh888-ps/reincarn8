// docs/launch/posts.md: each title and post fits where it will be posted, so
// a later edit can't push one over. A post is the ```text block under its
// ### heading, exactly as it would be pasted.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "https://github.com/harshdeepsingh888-ps/reincarn8";

/** Each ### heading's first ```text block, in order: [{ heading, text }]. */
function posts(markdown) {
  const found = [];
  let heading = null;
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith("### ")) {
      heading = line.slice(4).trim();
    } else if (line.startsWith("## ")) {
      heading = null;
    } else if (line === "```text" && heading !== null) {
      const end = lines.indexOf("```", index + 1);
      assert.ok(end > index, `the block under "${heading}" is closed`);
      found.push({ heading, text: lines.slice(index + 1, end).join("\n") });
      heading = null;
      index = end;
    }
  }
  return found;
}

/** Characters as X and Bluesky count them for plain text: code points, links at full length (stricter than X's 23). */
const characters = (text) => [...text].length;
const words = (text) => text.split(/\s+/).filter((word) => word !== "").length;

const all = posts(readFileSync(join(root, "docs", "launch", "posts.md"), "utf8"));
const named = (prefix) => all.filter((post) => post.heading.startsWith(prefix));

test("posts.md has every post the launch needs", () => {
  assert.deepEqual(
    all.map((post) => post.heading),
    ["Title, option A", "Title, option B", "First comment", "r/LocalLLaMA", "r/LangChain", "Post 1", "Post 2", "Post 3", "Post 4", "Post 5"],
  );
});

test("Show HN: each title starts with \"Show HN: Reincarn8 – \" and has at most 80 characters", () => {
  const titles = named("Title, option");
  assert.equal(titles.length, 2);
  for (const { heading, text } of titles) {
    assert.equal(text.includes("\n"), false, heading);
    assert.ok(text.startsWith("Show HN: Reincarn8 – "), heading);
    assert.ok(characters(text) <= 80, `${heading}: ${characters(text)} characters`);
  }
});

test("Show HN: the first comment has at most 250 words and links the repository", () => {
  const [comment] = named("First comment");
  assert.ok(words(comment.text) <= 250, `${words(comment.text)} words`);
  assert.ok(comment.text.includes(REPO));
});

test("Reddit: each post has at most 200 words, a title line, and links the repository", () => {
  const reddit = named("r/");
  assert.equal(reddit.length, 2);
  for (const { heading, text } of reddit) {
    assert.ok(words(text) <= 200, `${heading}: ${words(text)} words`);
    assert.match(text, /^Title: \S/, heading);
    assert.ok(text.includes(REPO), heading);
  }
});

test("X/Bluesky: at most 5 posts, each at most 280 characters, and the thread links the repository", () => {
  const thread = named("Post ");
  assert.ok(thread.length >= 1 && thread.length <= 5, String(thread.length));
  for (const { heading, text } of thread) {
    assert.ok(characters(text) <= 280, `${heading}: ${characters(text)} characters`);
  }
  assert.ok(thread[0].text.includes(REPO), "the first post links the repository");
});

test("the counters: code points, not UTF-16 units, and words split on any whitespace", () => {
  assert.equal(characters("Reincarn8 – é😀"), 14);
  assert.equal(words(" a  b\nc\t- d "), 5);
});
