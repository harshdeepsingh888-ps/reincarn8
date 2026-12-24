import assert from "node:assert/strict";
import test from "node:test";

import { createExampleReincarn8, serverUrl, viewerUrl } from "../src/base-url";

test("the API is called at 127.0.0.1, and the viewer opened at localhost", () => {
  assert.equal(serverUrl({}), "http://127.0.0.1:4000");
  assert.equal(viewerUrl({}), "http://localhost:4000");
  assert.equal(viewerUrl({ REINCARN8_BASE_URL: "http://127.0.0.1:4100/" }), "http://localhost:4100");
});

test("without REINCARN8_BASE_URL, the server is this repository's, on the PORT its .env sets", () => {
  assert.equal(serverUrl({ PORT: "4100" }), "http://127.0.0.1:4100");
  assert.equal(viewerUrl({ PORT: "4100" }), "http://localhost:4100");
  assert.equal(serverUrl({ PORT: " 4100 ", REINCARN8_BASE_URL: "http://127.0.0.1:5000" }), "http://127.0.0.1:5000");
  for (const port of ["", "abc", "0", "70000", "41.5"]) {
    assert.equal(serverUrl({ PORT: port }), "http://127.0.0.1:4000", port);
  }
});

test("the scripts' Reincarn8 sends to the server on the PORT the .env sets, as their links say", async () => {
  // createReincarn8() alone would send to 4000: the SDK reads REINCARN8_BASE_URL, not PORT.
  const urls: string[] = [];
  const r8 = createExampleReincarn8({ PORT: "4100" }, {
    apiKey: "at_example_test",
    logger: () => {},
    fetch: async (url) => {
      urls.push(url);
      return { status: 200, headers: { get: () => null }, text: async () => "{}" };
    },
  });
  await r8.trace("check", () => "ok");
  await r8.shutdown();
  assert.deepEqual(urls, ["http://127.0.0.1:4100/v1/spans"]);
});

test("another server's address is used as it is", () => {
  const env = { REINCARN8_BASE_URL: " https://traces.example.com/ " };
  assert.equal(serverUrl(env), "https://traces.example.com");
  assert.equal(viewerUrl(env), "https://traces.example.com");
  for (const url of ["http://127.0.0.10:4000", "http://127.0.0.1.nip.io", "https://traces.example.com/at"]) {
    assert.equal(viewerUrl({ REINCARN8_BASE_URL: url }), url);
  }
});
