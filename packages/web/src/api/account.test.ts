import { expect, test } from "vitest";

import { accountServer, ASHA, listedKey, refusal, TRACE_ID } from "../test/account-server";
import { AccountError, createAccountApi } from "./account";

const ORIGIN = "http://localhost:4000";

test("calls go to the page's own server with its cookie, as JSON, and leave no trace of the address", async () => {
  const server = accountServer();
  await createAccountApi(ORIGIN, server.fetchImpl).signIn({ email: "asha@example.com", password: "p" });

  const [call] = server.calls;
  expect(call?.url.href).toBe(`${ORIGIN}/api/sign-in`);
  expect(call?.init).toMatchObject({ method: "POST", credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer" });
  expect(new Headers(call?.init.headers).get("content-type")).toBe("application/json");
  expect(new Headers(call?.init.headers).has("authorization")).toBe(false);
  expect(call?.init.body).toBe('{"email":"asha@example.com","password":"p"}');
});

test("a refusal carries the server's words and what is wrong with each field", async () => {
  const server = accountServer({ answers: { "/api/setup": () => refusal(400, "Check the form.", { password: "Use at least 12 characters." }) } });
  const error = await createAccountApi(ORIGIN, server.fetchImpl)
    .setup({ code: "c", name: "n", email: "e", password: "p" })
    .catch((reason: unknown) => reason);

  expect(error).toBeInstanceOf(AccountError);
  expect(error).toMatchObject({ message: "Check the form.", status: 400, fields: { password: "Use at least 12 characters." }, fromApi: true });
});

test("an answer of another shape is an error, not a person", async () => {
  const server = accountServer({ answers: { "/api/sign-in": () => Response.json({ user: { ...ASHA, email: null } }) } });
  await expect(createAccountApi(ORIGIN, server.fetchImpl).signIn({ email: "e", password: "p" })).rejects.toMatchObject({ fromApi: false });
});

test("projectOfTrace: null for a run no project has, and an error for a server in trouble", async () => {
  const server = accountServer();
  const api = createAccountApi(ORIGIN, server.fetchImpl);
  expect(await api.projectOfTrace(TRACE_ID)).toBeNull();
  server.answers[`/api/traces/${TRACE_ID}`] = () => refusal(500, "Internal error.");
  await expect(api.projectOfTrace(TRACE_ID)).rejects.toMatchObject({ status: 500 });
});

test("lists of another shape are errors, not rows", async () => {
  const server = accountServer({ user: ASHA, keys: { p1: [listedKey("laptop"), { ...listedKey("ci"), canRevoke: undefined as never }] } });
  const api = createAccountApi(ORIGIN, server.fetchImpl);
  await expect(api.keys("p1")).rejects.toMatchObject({ fromApi: false });
  server.people = [{ ...ASHA, role: "owner", lastSeenAt: 5 as never, keys: 0 }];
  await expect(api.people("w1")).rejects.toMatchObject({ fromApi: false });
  server.people = [{ ...ASHA, role: "owner", lastSeenAt: null, keys: 0 }];
  await expect(api.people("w1")).resolves.toEqual({ people: server.people, invites: [] });
  server.answers["/api/account"] = () => Response.json({ user: ASHA, otherSessions: 2 });
  await expect(api.otherSessions()).rejects.toMatchObject({ fromApi: false });
});

test("a 401 says the session ended, before the call fails; signing in with a wrong password does not", async () => {
  const signedOut: string[] = [];
  const server = accountServer({
    answers: {
      "/api/workspaces/w1/people": () => refusal(401, "Sign in first."),
      "/api/account": () => refusal(403, "Not yours."),
      "/api/sign-in": () => refusal(401, "That email and password don't match."),
    },
  });
  const api = createAccountApi(ORIGIN, server.fetchImpl, () => signedOut.push("out"));
  await expect(api.signIn({ email: "e", password: "p" })).rejects.toMatchObject({ status: 401 });
  await expect(api.otherSessions()).rejects.toMatchObject({ status: 403 });
  expect(signedOut).toEqual([]);
  await expect(api.people("w1")).rejects.toMatchObject({ status: 401 });
  expect(signedOut).toEqual(["out"]);
});

test("an id is one part of the address, whatever is in it", async () => {
  const server = accountServer({ answers: { "/api/keys/..%2Fpeople%3Fa": () => new Response(null, { status: 204 }) } });
  await createAccountApi(ORIGIN, server.fetchImpl).revokeKey("../people?a");
  expect(server.changes()).toEqual(["DELETE /api/keys/..%2Fpeople%3Fa"]);
});
