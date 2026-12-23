import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { Pool } from "pg";

import { connectionSettings, type SettingsClient } from "../src/config/connection-settings";

describe("the server's connection settings", () => {
  test("a new connection runs SET jit = off, finished before the hook resolves", async () => {
    const sent: string[] = [];
    let finished = false;
    const client: SettingsClient = {
      query: async (text) => {
        sent.push(text);
        await new Promise((resolve) => setImmediate(resolve));
        finished = true;
      },
    };
    await connectionSettings()(client);
    assert.deepEqual(sent, ["SET jit = off"]);
    assert.equal(finished, true);
  });

  test("a SET that fails is logged, and the hook still resolves", async () => {
    const logged: string[] = [];
    const hook = connectionSettings((message) => logged.push(message));
    await hook({ query: async () => Promise.reject(new Error("unrecognized configuration parameter")) });
    assert.equal(logged.length, 1);
    assert.match(logged[0] ?? "", /SET jit = off.*unrecognized configuration parameter/);
  });

  test("is pg's Pool option onConnect", () => {
    const onConnect = connectionSettings();
    const pool = new Pool({ onConnect });
    assert.equal(pool.options.onConnect, onConnect);
  });
});
