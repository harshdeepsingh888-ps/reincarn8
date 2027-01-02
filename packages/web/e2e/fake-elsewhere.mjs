// Loaded before the server: GitHub's and Google's part of a sign-in, for people whose code is their name there;
// Slack, with one channel; and Polar, with one plan, where whoever went to the checkout has paid.
const PEOPLE = {
  "asha-rao": { id: 7, name: "Asha Rao" },
  "dev-m": { id: 8, name: "Dev Mehta" },
};

/** What Google answers a code with: who it is for, in a token that only its own server could have sent. */
function idToken(name) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const email = `${name}@example.com`;
  const claims = { iss: "https://accounts.google.com", aud: process.env.REINCARN8_GOOGLE_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600, sub: `google-${PEOPLE[name].id}`, email, email_verified: true, name: PEOPLE[name].name };
  return `${part({ alg: "RS256" })}.${part(claims)}.c2ln`;
}

/** Of Polar's customers, by their id. */
const paying = new Map();
const product = { id: "5f8e2b1c-1111-4111-8111-1234567890ab", name: "Reincarn8 Pro", recurring_interval: "month", recurring_interval_count: 1, prices: [{ amount_type: "fixed", price_amount: 900, price_currency: "usd" }] };

function polar(pathname, body) {
  if (pathname.startsWith("/v1/products/")) {
    return product;
  }
  if (pathname === "/v1/customers/") {
    const id = `customer-of-${body.email}`;
    paying.set(id, []);
    return { id };
  }
  if (pathname === "/v1/checkouts/") {
    paying.set(body.customer_id, [{ product_id: product.id, current_period_end: "2027-01-28T10:00:00Z", cancel_at_period_end: false }]);
    return { url: `https://sandbox.polar.sh/checkout?${new URLSearchParams({ success: body.success_url, back: body.return_url })}` };
  }
  if (pathname === "/v1/customer-sessions/") {
    return { customer_portal_url: `https://sandbox.polar.sh/portal?${new URLSearchParams({ back: body.return_url })}` };
  }
  const id = decodeURIComponent(pathname.split("/")[3]);
  return { id, active_subscriptions: paying.get(id) };
}

const elsewhere = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const { host, pathname } = new URL(input instanceof Request ? input.url : input);
  if (host === "github.com" && pathname === "/login/oauth/access_token") {
    const code = new URLSearchParams(init?.body?.toString()).get("code") ?? "";
    return Response.json(code in PEOPLE ? { access_token: code } : { error: "bad_verification_code" });
  }
  if (host === "oauth2.googleapis.com") {
    const code = new URLSearchParams(init?.body?.toString()).get("code") ?? "";
    return code in PEOPLE ? Response.json({ id_token: idToken(code) }) : Response.json({ error: "invalid_grant" }, { status: 400 });
  }
  if (host === "api.github.com") {
    const login = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    return Response.json(
      pathname === "/user" ? { login, ...PEOPLE[login] } : [{ email: `${login}@example.com`, primary: true, verified: true }],
    );
  }
  if (host === "sandbox-api.polar.sh") {
    return Response.json(polar(pathname, init.body === undefined ? undefined : JSON.parse(init.body)));
  }
  if (host === "hooks.slack.com") {
    return new Response(null, { status: pathname === "/services/T0/B0/open" ? 200 : 404 });
  }
  return elsewhere(input, init);
};
