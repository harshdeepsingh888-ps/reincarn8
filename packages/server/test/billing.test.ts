import assert from "node:assert/strict";
import test from "node:test";

import type { SignInSettings } from "../src/config/sign-in-settings";
import { parsePolarSettings, type FreePlan } from "../src/config/polar-settings";
import { createPolar, isFromPolar, PolarError, readMessage } from "../src/modules/billing/polar";
import { FakePolar, PRODUCT, sign, WEBHOOK_SECRET } from "./helpers/fake-polar";

const ALL = {
  REINCARN8_POLAR_ACCESS_TOKEN: "polar_oat_token",
  REINCARN8_POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
  REINCARN8_POLAR_PRODUCT_ID: PRODUCT.toUpperCase(),
  REINCARN8_PAID_STEPS_PER_MONTH: "200000",
};
const signIn = { publicUrl: "https://app.example.com" } as SignInSettings;
const free = { limits: { steps: 10_000, bytes: 50_000_000 }, retentionDays: 14 };

test("a server sells nothing until it has every setting for it", () => {
  assert.equal(parsePolarSettings({}, signIn, free), undefined);
  assert.deepEqual(parsePolarSettings(ALL, signIn, free), {
    accessToken: "polar_oat_token",
    webhookSecret: WEBHOOK_SECRET,
    productId: PRODUCT,
    sandbox: false,
    limits: { steps: 200_000, bytes: null },
    retentionDays: null,
  });
  assert.equal(parsePolarSettings({ ...ALL, REINCARN8_POLAR_SERVER: "Sandbox" }, signIn, free)?.sandbox, true);
});

test("settings that would take money and give nothing for it stop startup, and no message repeats a secret", () => {
  const refused = (env: NodeJS.ProcessEnv, why: RegExp, { signedIn = signIn, without = free }: { signedIn?: SignInSettings | null; without?: FreePlan } = {}) =>
    assert.throws(
      () => parsePolarSettings(env, signedIn ?? undefined, without),
      (error: Error) => why.test(error.message) && !error.message.includes(WEBHOOK_SECRET) && !error.message.includes("polar_oat"),
    );
  refused({ ...ALL, REINCARN8_POLAR_WEBHOOK_SECRET: "" }, /needs REINCARN8_POLAR_WEBHOOK_SECRET too/);
  refused({ REINCARN8_PAID_STORAGE_MB: "500" }, /needs REINCARN8_POLAR_ACCESS_TOKEN and .* too/);
  refused(ALL, /sign in with GitHub/, { signedIn: null });
  refused({ ...ALL, REINCARN8_POLAR_ACCESS_TOKEN: "polar_oat token" }, /Invalid REINCARN8_POLAR_ACCESS_TOKEN value/);
  refused({ ...ALL, REINCARN8_POLAR_PRODUCT_ID: "pro" }, /Invalid REINCARN8_POLAR_PRODUCT_ID value/);
  refused({ ...ALL, REINCARN8_POLAR_SERVER: "test" }, /Invalid REINCARN8_POLAR_SERVER value/);
  refused(ALL, /has to give more/, { without: { limits: { steps: null, bytes: null }, retentionDays: null } });
  refused({ ...ALL, REINCARN8_PAID_STEPS_PER_MONTH: "10000", REINCARN8_PAID_STORAGE_MB: "50" }, /has to give more/);
  // More steps, and less room.
  refused({ ...ALL, REINCARN8_PAID_STORAGE_MB: "49" }, /has to give more/);
  for (const days of ["14", "0", "soon"]) {
    refused({ ...ALL, REINCARN8_PAID_RETENTION_DAYS: days }, /Invalid REINCARN8_PAID_RETENTION_DAYS value/);
  }
  refused({ ...ALL, REINCARN8_PAID_RETENTION_DAYS: "90" }, /without REINCARN8_RETENTION_DAYS every run is kept forever/, { without: { ...free, retentionDays: null } });
});

test("a plan can give no more than longer keeping", () => {
  const sold = parsePolarSettings(
    { ...ALL, REINCARN8_PAID_STEPS_PER_MONTH: "10000", REINCARN8_PAID_STORAGE_MB: "50", REINCARN8_PAID_RETENTION_DAYS: "90" },
    signIn,
    free,
  );
  assert.deepEqual([sold?.limits, sold?.retentionDays], [free.limits, 90]);
});

test("only what Polar signed, a moment ago, with this secret counts", () => {
  const { body, headers } = sign('{"type":"customer.state_changed"}');
  const parts = { id: headers["webhook-id"], timestamp: headers["webhook-timestamp"], signature: headers["webhook-signature"] };
  const check = (changed: Partial<Record<keyof typeof parts, string | undefined>> = {}, text = body, secret = WEBHOOK_SECRET, now = Date.now()) =>
    isFromPolar(secret, { ...parts, ...changed }, Buffer.from(text), now);
  assert.equal(check(), true);
  assert.equal(check({ signature: `v1,AAAA ${parts.signature}` }), true, "one of several, as while a secret changes");
  assert.equal(check({ signature: parts.signature.replace("v1,", "v1a,") }), false);
  assert.equal(check({ signature: "v1," }), false);
  assert.equal(check({ signature: undefined }), false);
  assert.equal(check({ id: "evt_2" }), false);
  assert.equal(check({ timestamp: String(Number(parts.timestamp) + 1) }), false);
  assert.equal(check({ timestamp: "soon" }), false);
  assert.equal(check({}, `${body} `), false);
  assert.equal(check({}, body, WEBHOOK_SECRET.replace("whsec_", "whsec_A")), false);
  assert.equal(check({}, body, WEBHOOK_SECRET, Date.now() + 6 * 60_000), false, "sent again later by someone who saw it");

  const old = sign(body, { key: Buffer.from("whsec_from-before-september") });
  const oldParts = { id: old.headers["webhook-id"], timestamp: old.headers["webhook-timestamp"], signature: old.headers["webhook-signature"] };
  assert.equal(isFromPolar("whsec_from-before-september", oldParts, Buffer.from(body)), true);

  // In base64 this secret would be no key at all, which anyone can sign with.
  const forged = sign(body, { key: Buffer.alloc(0) });
  const forgedParts = { id: forged.headers["webhook-id"], timestamp: forged.headers["webhook-timestamp"], signature: forged.headers["webhook-signature"] };
  assert.equal(isFromPolar("whsec_!!!!!!!!!!!!!!!!!!!!!!!!", forgedParts, Buffer.from(body)), false);
});

test("a message counts when it is about a customer's state, and only the plan sold here is in it", () => {
  const at = "2026-12-28T04:00:00.000Z";
  const subscription = { product_id: PRODUCT, current_period_end: "2027-01-28T04:00:00Z", cancel_at_period_end: false };
  const message = (active: unknown, type = "customer.state_changed") => ({ type, timestamp: at, data: { id: "c1", active_subscriptions: active } });
  const read = (active: unknown) => readMessage(message(active), PRODUCT);
  const nothing = { customerId: "c1", paid: false, renewsAt: null, ends: false, asOf: new Date(at) };
  assert.deepEqual(read([]), nothing);
  assert.deepEqual(read([{ ...subscription, product_id: "another-product" }]), nothing);
  assert.deepEqual(read([subscription]), { ...nothing, paid: true, renewsAt: subscription.current_period_end });
  const ending = { ...subscription, current_period_end: "2027-02-10T04:00:00Z", cancel_at_period_end: true };
  assert.deepEqual(read([ending]), { ...nothing, paid: true, renewsAt: ending.current_period_end, ends: true });
  assert.equal(read([ending, subscription])?.ends, false, "of two, the one that goes on");
  assert.equal(readMessage(message([], "order.paid"), PRODUCT), null);
  for (const odd of [null, [], "x", {}, message(undefined), { ...message([]), timestamp: "never" }]) {
    assert.equal(readMessage(odd, PRODUCT), null, JSON.stringify(odd));
  }
});

test("the price is Polar's, and is left out when one number would not say it", async () => {
  const polar = new FakePolar();
  assert.deepEqual(await polar.client.product(), { name: "Reincarn8 Pro", price: { amount: 900, currency: "usd", per: "month", every: 1 } });
  const [price] = polar.product.prices as unknown[];
  polar.product = { ...polar.product, prices: [price, { amount_type: "seat_based", price_currency: "usd" }] };
  assert.equal((await polar.client.product()).price, null);
});

test("an answer that is not what Polar gives is an error that says which, without the token", async () => {
  const given = (response: () => Response) => createPolar({ accessToken: "polar_oat_token", productId: PRODUCT, sandbox: false, fetchImpl: async () => response() });
  const refused = (response: () => Response, why: RegExp, call: () => Promise<unknown> = () => given(response).stateOf("c1")) =>
    assert.rejects(call, (error) => error instanceof PolarError && why.test(error.message) && !error.message.includes("polar_oat"));
  await refused(() => new Response("<html>", { status: 200 }), /GET \/v1\/customers\/c1\/state: 200, but no JSON/);
  await refused(() => new Response('{"id":"c1"}'), /not the answer that version 2026-10 gives/);
  await refused(() => new Response('{"detail":"no"}', { status: 401 }), /401 \{"detail":"no"\}/);
  await refused(() => { throw new Error("no network"); }, /no network/);
  // A browser goes there.
  const script = () => new Response('{"url":"javascript:alert(1)"}');
  await refused(script, /not the answer/, () => given(script).checkoutUrl("c1", { success: "https://a.example", back: "https://a.example" }));
});
