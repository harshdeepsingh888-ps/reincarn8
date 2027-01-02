import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { createGitHub } from "../../src/modules/accounts/github";
import type { Provider } from "../../src/modules/accounts/identity";

/** GitHub, as far as signing in goes: its page that asks, and the three answers the server reads. */

export interface Person {
  id: number;
  login: string;
  name: string | null;
  emails: Array<{ email: string; primary: boolean; verified: boolean }>;
}

export const person = (id: number, login: string, name: string | null, email = `${login}@example.com`): Person => ({
  id,
  login,
  name,
  emails: [{ email, primary: true, verified: true }],
});

const CLIENT = { clientId: "Ov23liTheClient", clientSecret: "s3cr3t-of-the-client" };
const CALLBACK = "https://app.example.com/api/github/callback";

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export class FakeGitHub {
  readonly asked: string[] = [];
  /** For a test: what an address answers instead. */
  instead: ((url: string) => Response | undefined) | undefined;
  private given = 0;
  private readonly codes = new Map<string, { person: Person; challenge: string }>();
  private readonly tokens = new Map<string, Person>();

  readonly client: Provider = createGitHub({ ...CLIENT, callbackUrl: CALLBACK, fetchImpl: (input, init) => this.fetch(String(input), init ?? {}) });

  /** Someone says yes on the page at `url`: the path that GitHub sends their browser back to. */
  yes(url: string, who: Person): string {
    const page = new URL(url);
    assert.equal(`${page.origin}${page.pathname}`, "https://github.com/login/oauth/authorize");
    const asked = Object.fromEntries(page.searchParams);
    assert.equal(asked.client_id, CLIENT.clientId);
    assert.equal(asked.redirect_uri, CALLBACK);
    assert.equal(asked.scope, "user:email");
    assert.equal(asked.code_challenge_method, "S256");
    assert.ok(!url.includes(CLIENT.clientSecret));
    const code = `code-${(this.given += 1)}`;
    this.codes.set(code, { person: who, challenge: asked.code_challenge ?? "" });
    return `/api/github/callback?${new URLSearchParams({ code, state: asked.state ?? "" }).toString()}`;
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    this.asked.push(url);
    const other = this.instead?.(url);
    if (other !== undefined) {
      return other;
    }
    const headers = new Headers(init.headers);
    assert.equal(headers.get("user-agent"), "reincarn8");
    assert.equal(init.redirect, "error");
    if (url === "https://github.com/login/oauth/access_token") {
      const form = init.body as URLSearchParams;
      assert.deepEqual([form.get("client_id"), form.get("client_secret"), form.get("redirect_uri")], [CLIENT.clientId, CLIENT.clientSecret, CALLBACK]);
      const code = form.get("code") ?? "";
      const known = this.codes.get(code);
      this.codes.delete(code);
      if (known === undefined || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== known.challenge) {
        return answer({ error: "bad_verification_code", error_description: "The code passed is incorrect or expired." });
      }
      const token = `gho_${code}`;
      this.tokens.set(token, known.person);
      return answer({ access_token: token, scope: "user:email", token_type: "bearer" });
    }
    const who = this.tokens.get(headers.get("authorization")?.replace("Bearer ", "") ?? "");
    if (who === undefined) {
      return answer({ message: "Bad credentials" }, 401);
    }
    switch (url) {
      case "https://api.github.com/user":
        return answer({ id: who.id, login: who.login, name: who.name, email: null, type: "User" });
      case "https://api.github.com/user/emails?per_page=100":
        return answer(who.emails);
      default:
        return answer({ message: "Not Found" }, 404);
    }
  }
}
