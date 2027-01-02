import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { createGoogle } from "../../src/modules/accounts/google";
import type { Provider } from "../../src/modules/accounts/identity";

/** Google, as far as signing in goes: its page that asks, and the one answer the server reads. */

export interface GooglePerson {
  sub: string;
  email: string;
  email_verified?: boolean;
  name?: string;
}

const CLIENT = { clientId: "1234-abc.apps.googleusercontent.com", clientSecret: "GOCSPX-s3cr3t" };
const CALLBACK = "https://app.example.com/api/google/callback";

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export class FakeGoogle {
  readonly asked: string[] = [];
  /** For a test: what is said of the person besides, or what is answered instead. */
  claims: Record<string, unknown> = {};
  instead: (() => Response) | undefined;
  private given = 0;
  private readonly codes = new Map<string, { person: GooglePerson; challenge: string }>();

  readonly client: Provider = createGoogle({ ...CLIENT, callbackUrl: CALLBACK, fetchImpl: (input, init) => this.fetch(String(input), init ?? {}) });

  /** Someone says yes on the page at `url`: the path that Google sends their browser back to. */
  yes(url: string, who: GooglePerson): string {
    const page = new URL(url);
    assert.equal(`${page.origin}${page.pathname}`, "https://accounts.google.com/o/oauth2/v2/auth");
    const asked = Object.fromEntries(page.searchParams);
    assert.deepEqual([asked.client_id, asked.redirect_uri, asked.scope, asked.response_type], [CLIENT.clientId, CALLBACK, "openid email profile", "code"]);
    assert.equal(asked.code_challenge_method, "S256");
    assert.ok(!url.includes(CLIENT.clientSecret));
    const code = `4/0A-${(this.given += 1)}`;
    this.codes.set(code, { person: who, challenge: asked.code_challenge ?? "" });
    return `/api/google/callback?${new URLSearchParams({ code, state: asked.state ?? "", scope: "email profile openid", authuser: "0", prompt: "none" }).toString()}`;
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    this.asked.push(url);
    assert.equal(url, "https://oauth2.googleapis.com/token");
    assert.equal(init.redirect, "error");
    if (this.instead !== undefined) {
      return this.instead();
    }
    const form = Object.fromEntries(init.body as URLSearchParams);
    assert.deepEqual(
      [form.client_id, form.client_secret, form.redirect_uri, form.grant_type],
      [CLIENT.clientId, CLIENT.clientSecret, CALLBACK, "authorization_code"],
    );
    const known = this.codes.get(form.code ?? "");
    this.codes.delete(form.code ?? "");
    if (known === undefined || createHash("sha256").update(form.code_verifier ?? "").digest("base64url") !== known.challenge) {
      return answer({ error: "invalid_grant", error_description: "Bad Request" }, 400);
    }
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "https://accounts.google.com", aud: CLIENT.clientId, iat: now, exp: now + 3599, email_verified: true, ...known.person, ...this.claims };
    return answer({
      access_token: `ya29.${form.code}`,
      expires_in: 3599,
      scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile",
      token_type: "Bearer",
      id_token: `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.c2lnbmF0dXJl`,
    });
  }
}
