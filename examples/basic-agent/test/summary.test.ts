import assert from "node:assert/strict";
import test from "node:test";

import { runSummary } from "../src/summary";

const TRACE = "e1d55672316a44ac0881f7b9636d65bb";

test("the viewer link comes first, then the command that fetches the JSON", () => {
  assert.deepEqual(runSummary(TRACE, { exportedSpans: 5, droppedSpans: 0 }, {}, "linux"), [
    `Trace ID: ${TRACE} (5 spans sent, 0 dropped)`,
    "",
    "Open it in the web UI:",
    `  http://localhost:4000/traces/${TRACE}`,
    "",
    "Or fetch the JSON:",
    `  curl -H "Authorization: Bearer $REINCARN8_API_KEY" http://127.0.0.1:4000/v1/traces/${TRACE}`,
  ]);
});

test("nothing sent: where it should have gone, and no link to a trace the server never got", () => {
  assert.deepEqual(runSummary(TRACE, { exportedSpans: 0, droppedSpans: 5 }, { PORT: "4100" }, "linux"), [
    `Trace ID: ${TRACE} (0 spans sent, 5 dropped)`,
    "",
    "Nothing reached the server at http://127.0.0.1:4100. Is it running (npm run dev)? Is REINCARN8_BASE_URL right?",
  ]);
});

test("both lines use the server the example sends to", () => {
  const lines = runSummary(TRACE, { exportedSpans: 5, droppedSpans: 0 }, { REINCARN8_BASE_URL: "https://r8.example.com/" }, "win32");
  assert.equal(lines[3], `  https://r8.example.com/traces/${TRACE}`);
  assert.equal(lines[6], `  curl.exe -H "Authorization: Bearer $env:REINCARN8_API_KEY" https://r8.example.com/v1/traces/${TRACE}`);
});
