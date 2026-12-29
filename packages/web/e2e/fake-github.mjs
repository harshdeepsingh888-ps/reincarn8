// Loaded before the server: GitHub's part of a sign-in, for people whose code and token are their login.
const PEOPLE = {
  "asha-rao": { id: 7, name: "Asha Rao" },
  "dev-m": { id: 8, name: "Dev Mehta" },
};

const elsewhere = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const { host, pathname } = new URL(input instanceof Request ? input.url : input);
  if (host === "github.com" && pathname === "/login/oauth/access_token") {
    const code = new URLSearchParams(init?.body?.toString()).get("code") ?? "";
    return Response.json(code in PEOPLE ? { access_token: code } : { error: "bad_verification_code" });
  }
  if (host === "api.github.com") {
    const login = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    return Response.json(
      pathname === "/user" ? { login, ...PEOPLE[login] } : [{ email: `${login}@example.com`, primary: true, verified: true }],
    );
  }
  return elsewhere(input, init);
};
