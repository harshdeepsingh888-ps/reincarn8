import { expect, test } from "vitest";

import { accountServer, ASHA, refusal, TRACE_ID } from "../test/account-server";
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
  const server = accountServer({ answers: { "/api/sign-in": () => Response.json({ user: { ...ASHA, role: "admin" } }) } });
  await expect(createAccountApi(ORIGIN, server.fetchImpl).signIn({ email: "e", password: "p" })).rejects.toMatchObject({ fromApi: false });
});

test("projectOfTrace: null for a run no project has, and an error for a server in trouble", async () => {
  const server = accountServer();
  const api = createAccountApi(ORIGIN, server.fetchImpl);
  expect(await api.projectOfTrace(TRACE_ID)).toBeNull();
  server.answers[`/api/traces/${TRACE_ID}`] = () => refusal(500, "Internal error.");
  await expect(api.projectOfTrace(TRACE_ID)).rejects.toMatchObject({ status: 500 });
});
