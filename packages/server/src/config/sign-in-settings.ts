/** Where people can sign in, on a server that many teams share. */
export const PROVIDERS = ["github", "google"] as const;
export type ProviderName = (typeof PROVIDERS)[number];
export const PROVIDER_NAMES: Readonly<Record<ProviderName, string>> = { github: "GitHub", google: "Google" };

/** This server, as it is known at GitHub or Google. */
export interface ProviderClient {
  clientId: string;
  clientSecret: string;
}

/** Signing in with GitHub or Google, for a server that many teams share. Read once at start, like every other setting. */
export interface SignInSettings {
  /** One of them, or both. */
  clients: Partial<Record<ProviderName, ProviderClient>>;
  /** Where browsers open this server, such as https://app.example.com: people are sent back there. */
  publicUrl: string;
  /** Who can make an account: anyone with an account at GitHub or Google, or only someone with an invite. */
  signUp: SignUp;
  /** The pages a person agrees to by signing in; null when the server has none. */
  termsUrl: string | null;
  privacyUrl: string | null;
}

export type SignUp = "open" | "invited";

const PUBLIC_URL = "REINCARN8_PUBLIC_URL";
const idOf = (at: ProviderName) => `REINCARN8_${at.toUpperCase()}_CLIENT_ID`;
const secretOf = (at: ProviderName) => `REINCARN8_${at.toUpperCase()}_CLIENT_SECRET`;
/** These do nothing without the others. */
const OPTIONAL = ["REINCARN8_SIGN_UP", "REINCARN8_TERMS_URL", "REINCARN8_PRIVACY_URL"] as const;

/**
 * Undefined when none of the settings is there, and people sign in with a
 * password. Some without the others throw: a server that was meant to use
 * GitHub or Google must not start with passwords. No message repeats a
 * secret.
 */
export function parseSignInSettings(env: NodeJS.ProcessEnv): SignInSettings | undefined {
  const read = (name: string) => env[name]?.trim() ?? "";
  const begun = PROVIDERS.filter((at) => read(idOf(at)) !== "" || read(secretOf(at)) !== "");
  const extra = OPTIONAL.filter((name) => read(name) !== "");
  if (begun.length === 0 && read(PUBLIC_URL) === "" && extra.length === 0) {
    return undefined;
  }
  if (begun.length === 0) {
    throw new Error(
      `${[PUBLIC_URL, ...OPTIONAL].filter((name) => read(name) !== "").join(" and ")} is for signing in with GitHub or Google. ` +
        `Set ${idOf("github")} and ${secretOf("github")}, or ${idOf("google")} and ${secretOf("google")}, too, or none of these to sign in with passwords`,
    );
  }
  const missing = [...begun.flatMap((at) => [idOf(at), secretOf(at)]), PUBLIC_URL].filter((name) => read(name) === "");
  if (missing.length > 0) {
    throw new Error(`Signing in with ${begun.map((at) => PROVIDER_NAMES[at]).join(" and ")} needs ${missing.join(" and ")} too`);
  }
  return {
    clients: Object.fromEntries(begun.map((at) => [at, parseClient(read, at)])),
    publicUrl: parsePublicUrl(read(PUBLIC_URL)),
    signUp: parseSignUp(read("REINCARN8_SIGN_UP")),
    termsUrl: parsePageUrl(read, "REINCARN8_TERMS_URL"),
    privacyUrl: parsePageUrl(read, "REINCARN8_PRIVACY_URL"),
  };
}

function parseClient(read: (name: string) => string, at: ProviderName): ProviderClient {
  for (const name of [idOf(at), secretOf(at)]) {
    if (!/^[\x21-\x7e]+$/.test(read(name))) {
      throw new Error(`Invalid ${name} value: it has a space or a character that is not ASCII. Copy it again from ${PROVIDER_NAMES[at]}`);
    }
  }
  // The ID is in the address that browsers go to. Of Google's two values, the secret must not get there by a mix-up.
  if (at === "google" && !read(idOf(at)).endsWith(".apps.googleusercontent.com")) {
    throw new Error(`Invalid ${idOf(at)} value: a client ID from Google ends with .apps.googleusercontent.com. Did you put the secret here?`);
  }
  return { clientId: read(idOf(at)), clientSecret: read(secretOf(at)) };
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parsePublicUrl(value: string): string {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  const web = url !== undefined && /^https?:$/.test(url.protocol) ? url : undefined;
  if (web?.origin !== value) {
    throw new Error(
      `Invalid ${PUBLIC_URL} value: ${value} (expected scheme, host and port only, such as https://app.example.com, ` +
        `with no path or trailing slash${web === undefined ? "" : `; did you mean ${web.origin}?`})`,
    );
  }
  if (web.protocol === "http:" && !LOCAL_HOSTS.has(web.hostname)) {
    throw new Error(`Invalid ${PUBLIC_URL} value: ${value} (expected https: over http, anyone on the way could take a session over)`);
  }
  return value;
}

/** A page to link to: nothing but the web's own addresses, so that no setting makes a link that runs a script. */
function parsePageUrl(read: (name: string) => string, name: string): string | null {
  const value = read(name);
  if (value === "") {
    return null;
  }
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) {
    throw new Error(`Invalid ${name} value: ${value} (expected the address of a page, such as https://example.com/terms)`);
  }
  return value;
}

function parseSignUp(value: string): SignUp {
  const text = value.toLowerCase();
  if (text === "" || text === "open") {
    return "open";
  }
  if (text === "invited") {
    return text;
  }
  throw new Error(`Invalid REINCARN8_SIGN_UP value: ${value} (expected open or invited)`);
}
