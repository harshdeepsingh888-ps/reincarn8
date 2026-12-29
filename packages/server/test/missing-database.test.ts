import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";

import { describeFirstKeyError } from "../src/modules/auth/first-key";
import { describeError } from "../src/shared/describe-error";

test("without a database's address the server says so and does not start", () => {
  // Set but empty, so that a .env file does not fill them in.
  const none = { DATABASE_URL: "", PGHOST: "", PGDATABASE: "", PGUSER: "" };
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, ...none },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(status, 1);
  assert.match(stderr, /^Reincarn8 did not start: DATABASE_URL is not set\. Set it to the address of a PostgreSQL database/);
  assert.doesNotMatch(stdout, /listening/);
});

test("an error that holds others, as for a database that nobody answers at, is put into words", () => {
  const refused = (address: string) => new Error(`connect ECONNREFUSED ${address}:5432`);
  const both = new AggregateError([refused("::1"), refused("127.0.0.1")]);
  assert.equal(both.message, "");
  assert.equal(describeError(both), "connect ECONNREFUSED ::1:5432, connect ECONNREFUSED 127.0.0.1:5432");
  assert.match(describeFirstKeyError(both), /could not check for a first API key: connect ECONNREFUSED ::1:5432/);

  assert.equal(describeError(new Error("no such host")), "no such host");
  assert.equal(describeError(new TypeError("")), "TypeError");
  assert.equal(describeError("plain text"), "plain text");
});
