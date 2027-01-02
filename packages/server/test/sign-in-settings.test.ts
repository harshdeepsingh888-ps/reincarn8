import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSignInSettings } from "../src/config/sign-in-settings";

const GITHUB = { REINCARN8_GITHUB_CLIENT_ID: "Ov23liTheClient", REINCARN8_GITHUB_CLIENT_SECRET: "s3cr3t" };
const GOOGLE = { REINCARN8_GOOGLE_CLIENT_ID: "1234-abc.apps.googleusercontent.com", REINCARN8_GOOGLE_CLIENT_SECRET: "GOCSPX-s3cr3t" };
const URL_SET = { REINCARN8_PUBLIC_URL: "https://app.example.com" };
const SET = { ...GITHUB, ...URL_SET };

test("GitHub, Google or both, each with all it needs; or none of it", () => {
  assert.equal(parseSignInSettings({}), undefined);
  assert.equal(parseSignInSettings({ REINCARN8_GITHUB_CLIENT_ID: "", REINCARN8_GOOGLE_CLIENT_ID: "", REINCARN8_PUBLIC_URL: " " }), undefined, "as Docker Compose passes unset ones");
  const github = { clientId: "Ov23liTheClient", clientSecret: "s3cr3t" };
  const google = { clientId: "1234-abc.apps.googleusercontent.com", clientSecret: "GOCSPX-s3cr3t" };
  const rest = { publicUrl: "https://app.example.com", signUp: "open", termsUrl: null, privacyUrl: null };
  assert.deepEqual(parseSignInSettings(SET), { clients: { github }, ...rest });
  assert.deepEqual(parseSignInSettings({ ...GOOGLE, ...URL_SET }), { clients: { google }, ...rest });
  assert.deepEqual(parseSignInSettings({ ...SET, ...GOOGLE, REINCARN8_SIGN_UP: "Invited" }), { clients: { github, google }, ...rest, signUp: "invited" });

  const all = { ...SET, ...GOOGLE };
  for (const name of Object.keys(all)) {
    assert.throws(() => parseSignInSettings({ ...all, [name]: undefined }), new RegExp(`^Error: Signing in with GitHub and Google needs ${name} too$`));
  }
  assert.throws(() => parseSignInSettings({ ...SET, REINCARN8_GOOGLE_CLIENT_ID: GOOGLE.REINCARN8_GOOGLE_CLIENT_ID }), /needs REINCARN8_GOOGLE_CLIENT_SECRET too/, "half of Google, beside a whole GitHub");
  assert.throws(() => parseSignInSettings({ REINCARN8_SIGN_UP: "invited" }), /^Error: REINCARN8_SIGN_UP is for signing in with GitHub or Google\. Set .* too, or none of these/);
  assert.throws(() => parseSignInSettings(URL_SET), /^Error: REINCARN8_PUBLIC_URL is for signing in/);
  assert.throws(() => parseSignInSettings({ ...SET, REINCARN8_SIGN_UP: "yes" }), /expected open or invited/);

  const pages = { REINCARN8_TERMS_URL: "https://example.com/terms", REINCARN8_PRIVACY_URL: " https://example.com/privacy#what " };
  const parsed = parseSignInSettings({ ...SET, ...pages });
  assert.deepEqual([parsed?.termsUrl, parsed?.privacyUrl], ["https://example.com/terms", "https://example.com/privacy#what"]);
  for (const value of ["/terms", "example.com/terms", "javascript:alert(1)", "mailto:me@example.com"]) {
    assert.throws(() => parseSignInSettings({ ...SET, REINCARN8_TERMS_URL: value }), /Invalid REINCARN8_TERMS_URL value/, value);
  }
});

test("a value that can't be right is refused, and a secret is in no message", () => {
  const refused = (change: NodeJS.ProcessEnv, name: RegExp) =>
    assert.throws(
      () => parseSignInSettings({ ...SET, ...GOOGLE, ...change }),
      (error: Error) => name.test(error.message) && !error.message.includes("s3cr3t"),
    );
  refused({ REINCARN8_GITHUB_CLIENT_SECRET: "s3cr3t twice" }, /REINCARN8_GITHUB_CLIENT_SECRET value: it has a space/);
  refused({ REINCARN8_GOOGLE_CLIENT_SECRET: "GOCSPX-s3cr3t\u2026" }, /REINCARN8_GOOGLE_CLIENT_SECRET value: .* Copy it again from Google/);
  // The ID is in an address that everyone sees.
  refused({ REINCARN8_GOOGLE_CLIENT_ID: GOOGLE.REINCARN8_GOOGLE_CLIENT_SECRET }, /Did you put the secret here\?/);
});

test("the public address: an origin, over HTTPS unless it is this machine", () => {
  const at = (url: string) => parseSignInSettings({ ...SET, REINCARN8_PUBLIC_URL: url })?.publicUrl;
  for (const url of ["https://app.example.com", "https://app.example.com:8443", "http://localhost:4000", "http://127.0.0.1:4000"]) {
    assert.equal(at(url), url);
  }
  assert.throws(() => at("https://app.example.com/"), /did you mean https:\/\/app\.example\.com\?/);
  assert.throws(() => at("https://app.example.com/runs"), /did you mean https:\/\/app\.example\.com\?/);
  assert.throws(() => at("app.example.com"), /expected scheme, host and port only/);
  assert.throws(() => at("javascript:alert(1)"), /expected scheme, host and port only/);
  assert.throws(() => at("http://app.example.com"), /expected https/);
});
