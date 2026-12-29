import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_INGEST_MAX_BODY_BYTES,
  parseIngestMaxBodyBytes,
  parseWorkspaceLimits,
  parseWorkspacesPerPerson,
} from "../src/config/limits";

test("INGEST_MAX_BODY_BYTES defaults to 5 MiB when unset or blank", () => {
  assert.equal(DEFAULT_INGEST_MAX_BODY_BYTES, 5_242_880);
  assert.equal(parseIngestMaxBodyBytes(undefined), DEFAULT_INGEST_MAX_BODY_BYTES);
  assert.equal(parseIngestMaxBodyBytes("  "), DEFAULT_INGEST_MAX_BODY_BYTES);
});

test("INGEST_MAX_BODY_BYTES accepts a positive integer", () => {
  assert.equal(parseIngestMaxBodyBytes("1048576"), 1_048_576);
  assert.equal(parseIngestMaxBodyBytes(" 1024 "), 1024);
});

test("an invalid INGEST_MAX_BODY_BYTES stops startup instead of falling back", () => {
  for (const value of ["0", "-1", "1.5", "5mb", "1e6", "99999999999999999999"]) {
    assert.throws(() => parseIngestMaxBodyBytes(value), /Invalid INGEST_MAX_BODY_BYTES/, value);
  }
});

test("a workspace has no limits until the settings give it some", () => {
  assert.deepEqual(parseWorkspaceLimits({}), { steps: null, bytes: null });
  assert.deepEqual(parseWorkspaceLimits({ REINCARN8_WORKSPACE_STEPS_PER_MONTH: " " }), { steps: null, bytes: null });
  assert.deepEqual(parseWorkspaceLimits({ REINCARN8_WORKSPACE_STEPS_PER_MONTH: "10000", REINCARN8_WORKSPACE_STORAGE_MB: " 100 " }), {
    steps: 10_000,
    bytes: 100_000_000,
  });
  assert.equal(parseWorkspacesPerPerson({}), 10);
  assert.equal(parseWorkspacesPerPerson({ REINCARN8_WORKSPACES_PER_PERSON: "2" }), 2);
});

test("an invalid limit stops startup, and says which it is", () => {
  for (const value of ["0", "-1", "1.5", "10k", "1e6", "1000000001"]) {
    assert.throws(() => parseWorkspaceLimits({ REINCARN8_WORKSPACE_STEPS_PER_MONTH: value }), /Invalid REINCARN8_WORKSPACE_STEPS_PER_MONTH value/, value);
    assert.throws(() => parseWorkspaceLimits({ REINCARN8_WORKSPACE_STORAGE_MB: value }), /Invalid REINCARN8_WORKSPACE_STORAGE_MB value/, value);
    assert.throws(() => parseWorkspacesPerPerson({ REINCARN8_WORKSPACES_PER_PERSON: value }), /Invalid REINCARN8_WORKSPACES_PER_PERSON value/, value);
  }
});
