import { createHmac, timingSafeEqual } from "node:crypto";

import { isRecord } from "../../shared/validation";

/**
 * Polar (https://polar.sh) takes the payments: it asks for the card, charges
 * it, adds the tax and sends the invoices. This server knows only whether
 * someone pays, and until when.
 *
 * A version of its API works for about nine months, then every request to it
 * answers 404: https://polar.sh/docs/api-reference/versioning. The webhook
 * endpoint in Polar's dashboard has a version of its own, which should be this one.
 */
export const POLAR_VERSION = "2026-10";

/** Polar did not answer, or not as it should. The message is for the log. */
export class PolarError extends Error {
  constructor(
    message: string,
    /** Of its answer; undefined when there was none. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "PolarError";
  }
}

/** What Polar says of a customer's subscription. */
export interface PolarState {
  customerId: string;
  paid: boolean;
  /** When what is paid for ends; null when nothing is. */
  renewsAt: string | null;
  /** It ends then, and does not renew. */
  ends: boolean;
  /** When Polar said so, by its own clock. */
  asOf: Date;
}

export interface PolarProduct {
  name: string;
  /** Null for a product without one fixed price. */
  price: { /** In the currency's smallest unit, such as cents. */ amount: number; currency: string; per: string; /** Every how many of them. */ every: number } | null;
}

export interface Polar {
  /**
   * The customer with this address, made if there is none. Polar has one
   * customer for an address, so someone who deleted their account here and
   * comes back is the one they were.
   */
  customerFor(person: { id: string; email: string }): Promise<string>;
  /** Polar's page where the customer pays. */
  checkoutUrl(customerId: string, urls: { success: string; back: string }): Promise<string>;
  /** Polar's page where the customer changes their card, sees their invoices and cancels. It signs in whoever opens it. */
  portalUrl(customerId: string, back: string): Promise<string>;
  stateOf(customerId: string): Promise<PolarState>;
  product(): Promise<PolarProduct>;
}

export interface PolarOptions {
  accessToken: string;
  productId: string;
  sandbox: boolean;
  /** For tests. */
  fetchImpl?: typeof fetch;
}

const TIMEOUT_MS = 10_000;

const text = (value: unknown): value is string => typeof value === "string" && value !== "";

export function createPolar({ accessToken, productId, sandbox, fetchImpl = fetch }: PolarOptions): Polar {
  const server = sandbox ? "https://sandbox-api.polar.sh" : "https://api.polar.sh";

  /** The answer's JSON, and Polar's time. */
  async function ask(method: "GET" | "POST", path: string, body?: unknown): Promise<{ body: unknown; at: Date }> {
    const what = `${method} ${path.split("?")[0]}`;
    let status: number;
    let answer: string;
    let at: Date;
    try {
      const response = await fetchImpl(`${server}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
          "Polar-Version": POLAR_VERSION,
          "User-Agent": "reincarn8",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // The token does not go to wherever a redirect points.
        redirect: "error",
      });
      status = response.status;
      at = new Date(response.headers.get("date") ?? Date.now());
      answer = await response.text();
    } catch (error) {
      throw new PolarError(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (status < 200 || status > 299) {
      throw new PolarError(`${what}: ${status} ${answer.slice(0, 500)}`, status);
    }
    try {
      return { body: JSON.parse(answer), at };
    } catch {
      throw new PolarError(`${what}: ${status}, but no JSON`, status);
    }
  }

  function read<T>(value: unknown, what: string): T {
    if (value === undefined) {
      throw new PolarError(`${what}: not the answer that version ${POLAR_VERSION} gives`);
    }
    return value as T;
  }

  const idOf = (body: unknown) => (isRecord(body) && text(body.id) ? body.id : undefined);
  /** Only an address the browser may be sent to. */
  const urlOf = (body: unknown, field: string) => {
    const url = isRecord(body) ? body[field] : undefined;
    return text(url) && url.startsWith("https://") ? url : undefined;
  };

  return {
    async customerFor({ id, email }) {
      try {
        return read(idOf((await ask("POST", "/v1/customers/", { email, external_id: id })).body), "POST /v1/customers/");
      } catch (error) {
        if (!(error instanceof PolarError && error.status === 422)) {
          throw error;
        }
        // There is one with this address, or with this id from a try that was cut off.
        const { body } = await ask("GET", `/v1/customers/?${new URLSearchParams({ email })}`);
        const items = isRecord(body) && Array.isArray(body.items) ? body.items : [];
        const found = items.find((item) => isRecord(item) && text(item.email) && item.email.toLowerCase() === email.toLowerCase());
        const customerId = idOf(found);
        if (customerId === undefined) {
          throw error;
        }
        return customerId;
      }
    },

    async checkoutUrl(customerId, { success, back }) {
      const { body } = await ask("POST", "/v1/checkouts/", { products: [productId], customer_id: customerId, success_url: success, return_url: back });
      return read(urlOf(body, "url"), "POST /v1/checkouts/");
    },

    async portalUrl(customerId, back) {
      const { body } = await ask("POST", "/v1/customer-sessions/", { customer_id: customerId, return_url: back });
      return read(urlOf(body, "customer_portal_url"), "POST /v1/customer-sessions/");
    },

    async stateOf(customerId) {
      const { body, at } = await ask("GET", `/v1/customers/${encodeURIComponent(customerId)}/state`);
      return read(readState(body, productId, at) ?? undefined, "GET /v1/customers/…/state");
    },

    async product() {
      const { body } = await ask("GET", `/v1/products/${productId}`);
      return read(readProduct(body), "GET /v1/products/…");
    },
  };
}

/** A customer's state, as an answer or a webhook has it; null when it is none. */
function readState(body: unknown, productId: string, asOf: Date): PolarState | null {
  if (!isRecord(body) || !text(body.id) || !Array.isArray(body.active_subscriptions) || Number.isNaN(asOf.getTime())) {
    return null;
  }
  const ours = body.active_subscriptions
    .filter(isRecord)
    .filter((subscription) => subscription.product_id === productId)
    .map((subscription) => ({
      renewsAt: text(subscription.current_period_end) && !Number.isNaN(Date.parse(subscription.current_period_end)) ? subscription.current_period_end : null,
      ends: subscription.cancel_at_period_end === true,
    }))
    // Of two, the one that goes on for longer.
    .sort((a, b) => Number(a.ends) - Number(b.ends) || Date.parse(b.renewsAt ?? "0") - Date.parse(a.renewsAt ?? "0"))[0];
  return { customerId: body.id, paid: ours !== undefined, renewsAt: ours?.renewsAt ?? null, ends: ours?.ends ?? false, asOf };
}

function readProduct(body: unknown): PolarProduct | undefined {
  if (!isRecord(body) || !text(body.name)) {
    return undefined;
  }
  const prices = (Array.isArray(body.prices) ? body.prices : []).filter(isRecord).filter((price) => price.is_archived !== true);
  const [price] = prices;
  const { recurring_interval: per, recurring_interval_count: every } = body;
  // With a seat or a step priced apart, one number would not be what it costs.
  const fixed = prices.length === 1 && price?.amount_type === "fixed" && Number.isInteger(price.price_amount) && text(price.price_currency) && text(per);
  return {
    name: body.name,
    price: fixed ? { amount: price.price_amount as number, currency: price.price_currency as string, per: per as string, every: Number.isInteger(every) ? (every as number) : 1 } : null,
  };
}

/** How far the time of a message can be from this server's. */
const TOLERANCE_MS = 5 * 60_000;

/**
 * Whether Polar sent this: https://www.standardwebhooks.com. The key is what
 * the secret says in base64; for a secret made before 8 September 2026, the
 * secret itself.
 */
export function isFromPolar(
  secret: string,
  { id, timestamp, signature }: Record<"id" | "timestamp" | "signature", string | undefined>,
  body: Buffer,
  now = Date.now(),
): boolean {
  if (id === undefined || timestamp === undefined || signature === undefined || !/^\d{1,12}$/.test(timestamp)) {
    return false;
  }
  if (Math.abs(now - Number(timestamp) * 1000) > TOLERANCE_MS) {
    return false;
  }
  const given = signature
    .split(" ")
    .filter((part) => part.startsWith("v1,"))
    .map((part) => Buffer.from(part.slice(3), "base64"));
  // Only what is base64 all through: from another text a key of a byte or two could come, which anyone would guess.
  const encoded = /^whsec_([A-Za-z0-9+/]{22,}={0,2})$/.exec(secret)?.[1];
  const keys = [Buffer.from(secret), ...(encoded === undefined ? [] : [Buffer.from(encoded, "base64")])];
  return keys.some((key) => {
    const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest();
    return given.some((one) => one.length === expected.length && timingSafeEqual(one, expected));
  });
}

/** The state a message brings; null for a message about something else. */
export function readMessage(body: unknown, productId: string): PolarState | null {
  if (!isRecord(body) || body.type !== "customer.state_changed" || !text(body.timestamp)) {
    return null;
  }
  return readState(body.data, productId, new Date(body.timestamp));
}
