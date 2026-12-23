import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";

import { Pool } from "pg";

import { applyConnectionSettings, type SettingsClient } from "../src/config/connection-settings";

describe("the server's connection settings", () => {
  test("each new connection runs SET jit = off", async () => {
    const pool = new EventEmitter();
    applyConnectionSettings(pool);
    const sent: string[] = [];
    const client: SettingsClient = { query: async (text) => sent.push(text) };
    pool.emit("connect", client);
    pool.emit("connect", client);
    assert.deepEqual(sent, ["SET jit = off", "SET jit = off"]);
  });

  test("a SET that fails is logged and does not throw", async () => {
    const pool = new EventEmitter();
    const logged: string[] = [];
    applyConnectionSettings(pool, (message) => logged.push(message));
    pool.emit("connect", { query: async () => Promise.reject(new Error("unrecognized configuration parameter")) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(logged.length, 1);
    assert.match(logged[0] ?? "", /SET jit = off.*unrecognized configuration parameter/);
  });

  test("takes pg's Pool", () => {
    const pool = new Pool();
    applyConnectionSettings(pool);
    assert.equal(pool.listenerCount("connect"), 1);
  });
});
