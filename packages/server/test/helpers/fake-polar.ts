import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";

import { createPolar, POLAR_VERSION, type Polar } from "../../src/modules/billing/polar";

/** Polar, as far as selling one plan goes: customers, its two pages, their state, and its signed messages. */

export const PRODUCT = "5f8e2b1c-1111-4111-8111-1234567890ab";
const TOKEN = "polar_oat_the-token";
export const WEBHOOK_SECRET = `whsec_${Buffer.from("a key that is 32 bytes long, yes").toString("base64")}`;

interface Subscription {
  product_id: string;
  status: "active";
  current_period_end: string;
  cancel_at_period_end: boolean;
}

interface Customer {
  id: string;
  external_id: string | null;
  email: string;
  subscriptions: Subscription[];
}

const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", date: new Date().toUTCString() } });

export class FakePolar {
  readonly asked: string[] = [];
  readonly customers: Customer[] = [];
  /** For a test: what every request gets instead. */
  down: (() => Response) | undefined;
  readonly checkouts = new Map<string, { customer: Customer; success: string; back: string }>();
  product: Record<string, unknown> = {
    id: PRODUCT,
    name: "Reincarn8 Pro",
    recurring_interval: "month",
    recurring_interval_count: 1,
    prices: [{ amount_type: "fixed", price_amount: 900, price_currency: "usd", is_archived: false }],
  };

  readonly client: Polar = createPolar({ accessToken: TOKEN, productId: PRODUCT, sandbox: true, fetchImpl: (input, init) => this.fetch(String(input), init ?? {}) });

  /** Someone pays on the page at `url`: the page they come back to. */
  pay(url: string, renews = "2027-01-28T10:00:00.000Z"): string {
    const checkout = this.checkouts.get(url);
    assert.ok(checkout !== undefined, url);
    checkout.customer.subscriptions.push({ product_id: PRODUCT, status: "active", current_period_end: renews, cancel_at_period_end: false });
    return checkout.success;
  }

  state(customer: Customer): Record<string, unknown> {
    return { id: customer.id, external_id: customer.external_id, email: customer.email, active_subscriptions: customer.subscriptions, granted_benefits: [], active_meters: [] };
  }

  /** The message about a customer, signed as Polar signs it. */
  message(customer: Customer, { at = new Date(), type = "customer.state_changed" } = {}): { body: string; headers: Record<string, string> } {
    return sign(JSON.stringify({ type, timestamp: at.toISOString(), api_version: POLAR_VERSION, data: this.state(customer) }));
  }

  private async fetch(address: string, init: RequestInit): Promise<Response> {
    const url = new URL(address);
    assert.equal(url.origin, "https://sandbox-api.polar.sh");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${TOKEN}`);
    assert.equal(headers.get("polar-version"), "2026-10");
    assert.equal(init.redirect, "error");
    const route = `${init.method} ${url.pathname}`;
    this.asked.push(route);
    if (this.down !== undefined) {
      return this.down();
    }
    const body = init.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, string>);
    const byId = (id: string | undefined) => this.customers.find((one) => one.id === id);

    if (route === "POST /v1/customers/") {
      assert.deepEqual(Object.keys(body).sort(), ["email", "external_id"]);
      if (this.customers.some(({ email, external_id }) => email === body.email || external_id === body.external_id)) {
        return answer({ error: "RequestValidationError", detail: [{ loc: ["body", "email"], msg: "A customer with this email address already exists." }] }, 422);
      }
      const customer = { id: randomUUID(), external_id: body.external_id ?? "", email: body.email ?? "", subscriptions: [] };
      this.customers.push(customer);
      return answer(customer, 201);
    }
    if (route === "GET /v1/customers/") {
      const items = this.customers.filter(({ email }) => email === url.searchParams.get("email"));
      return answer({ items, pagination: { total_count: items.length, max_page: 1 } });
    }
    if (route === "POST /v1/checkouts/") {
      const customer = byId(body.customer_id);
      assert.ok(customer !== undefined);
      assert.deepEqual(body.products, [PRODUCT]);
      const page = `https://sandbox.polar.sh/checkout/${randomUUID()}`;
      this.checkouts.set(page, { customer, success: body.success_url ?? "", back: body.return_url ?? "" });
      return answer({ id: randomUUID(), url: page }, 201);
    }
    if (route === "POST /v1/customer-sessions/") {
      assert.ok(byId(body.customer_id) !== undefined);
      return answer({ customer_portal_url: `https://sandbox.polar.sh/portal?customer_session_token=of-${body.customer_id}&back=${body.return_url}` }, 201);
    }
    if (route === `GET /v1/products/${PRODUCT}`) {
      return answer(this.product);
    }
    const state = /^GET \/v1\/customers\/([^/]+)\/state$/.exec(route);
    const customer = byId(state?.[1]);
    return customer === undefined ? answer({ error: "ResourceNotFound", detail: "Not found" }, 404) : answer(this.state(customer));
  }
}

/** As Polar signs: `key` is what the secret says in base64, or for an old one the whole secret. */
export function sign(body: string, { key = Buffer.from(WEBHOOK_SECRET.slice(6), "base64"), at = Date.now(), id = "evt_1" }: { key?: Buffer; at?: number; id?: string } = {}) {
  const timestamp = String(Math.floor(at / 1000));
  const signature = `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
  return { body, headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signature } };
}
