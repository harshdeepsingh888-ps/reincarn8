import { describe, expect, test } from "vitest";

import { createAccountApi } from "../api/account";
import { accountServer, ASHA, MAIN, project, refusal, signUpBy } from "../test/account-server";
import { fakeFetch, jsonResponse, memoryStorage } from "../test/helpers";
import { askAccess, pickProject } from "./access";
import { PROJECT_STORAGE_KEY } from "./storage";

const ORIGIN = "http://localhost:4000";
const OLD = project("old", "2026-12-01T00:00:00.000Z");
const NEW = project("new", "2026-12-20T00:00:00.000Z");
const EMPTY = project("empty");

test("the project shown first: the last one looked at, else the one with the newest run, else the first", () => {
  expect(pickProject([EMPTY, OLD, NEW], OLD.id)).toBe(OLD);
  expect(pickProject([EMPTY, OLD, NEW], "gone")).toBe(NEW);
  expect(pickProject([EMPTY, OLD, NEW], null)).toBe(NEW);
  expect(pickProject([EMPTY, project("other")], null)).toBe(EMPTY);
  expect(pickProject([], null)).toBeUndefined();
});

describe("askAccess", () => {
  const ask = (fetchImpl: Parameters<typeof createAccountApi>[1], saved?: string) =>
    askAccess(createAccountApi(ORIGIN, fetchImpl), memoryStorage(saved === undefined ? {} : { [PROJECT_STORAGE_KEY]: saved }));

  test("signed in: who, and the project to show", async () => {
    const { fetchImpl } = accountServer({ user: ASHA, projects: [NEW, OLD] });
    const workspace = { id: MAIN, name: "Main", role: "owner" };
    expect(await ask(fetchImpl, OLD.id)).toEqual({
      state: "signed-in",
      user: ASHA,
      github: null,
      workspaces: [workspace],
      projects: [NEW, OLD],
      project: OLD,
      workspace,
    });
  });

  test("signed out, with or without an owner yet", async () => {
    expect(await ask(accountServer().fetchImpl)).toEqual({ state: "signed-out", setupNeeded: false, github: null });
    expect(await ask(accountServer({ setupNeeded: true }).fetchImpl)).toEqual({ state: "signed-out", setupNeeded: true, github: null });
    expect(await ask(accountServer({ github: signUpBy("open") }).fetchImpl)).toMatchObject({ github: signUpBy("open") });
  });

  test("a session that ends between the two calls is one that ended", async () => {
    const server = accountServer({ user: ASHA, github: signUpBy("invited"), answers: { "/api/workspaces": () => refusal(401, "Sign in first.") } });
    expect(await ask(server.fetchImpl)).toEqual({ state: "signed-out", setupNeeded: false, github: signUpBy("invited") });
  });

  test("a server without accounts takes only keys: no such route, or a page in its place", async () => {
    expect(await ask(fakeFetch({}))).toEqual({ state: "keys-only" });
    expect(await ask(fakeFetch({ "/api/session": () => new Response("<!doctype html>", { status: 200 }) }))).toEqual({ state: "keys-only" });
    expect(await ask(fakeFetch({ "/api/session": () => jsonResponse({ hello: true }) }))).toEqual({ state: "keys-only" });
  });

  test("a server in trouble is not taken for one without accounts", async () => {
    const down = () => Promise.reject(new TypeError("Failed to fetch"));
    expect(await ask(down)).toEqual({
      state: "failed",
      message: "Could not reach the server. Check that it is running, then try again.",
    });
    expect(await ask(accountServer({ answers: { "/api/session": () => refusal(429, "Too many requests.") } }).fetchImpl)).toEqual({
      state: "failed",
      message: "Too many requests.",
    });
    expect(await ask(fakeFetch({ "/api/session": () => new Response("<h1>Bad gateway</h1>", { status: 502 }) }))).toEqual({
      state: "failed",
      message: "The server answered HTTP 502: it may still be starting, so try again in a minute.",
    });
    expect(await ask(accountServer({ user: ASHA, projects: [] }).fetchImpl)).toMatchObject({ state: "failed" });
  });
});
