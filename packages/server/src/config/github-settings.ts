/** Signing in with GitHub, for a server that many teams share. Read once at start, like every other setting. */
export interface GitHubSettings {
  clientId: string;
  clientSecret: string;
  /** Where browsers open this server, such as https://app.example.com: GitHub sends people back there. */
  publicUrl: string;
  /** Who can make an account: anyone with a GitHub account, or only someone with an invite. */
  signUp: SignUp;
  /** The pages a person agrees to by signing in; null when the server has none. */
  termsUrl: string | null;
  privacyUrl: string | null;
}

export type SignUp = "open" | "invited";

const REQUIRED = ["REINCARN8_GITHUB_CLIENT_ID", "REINCARN8_GITHUB_CLIENT_SECRET", "REINCARN8_PUBLIC_URL"] as const;
/** These do nothing without the others. */
const OPTIONAL = ["REINCARN8_SIGN_UP", "REINCARN8_TERMS_URL", "REINCARN8_PRIVACY_URL"] as const;

/**
 * Undefined when none of the settings is there, and people sign in with a
 * password. Some without the others throw: a server that was meant to use
 * GitHub must not start with passwords. No message repeats the secret.
 */
export function parseGitHubSettings(env: NodeJS.ProcessEnv): GitHubSettings | undefined {
  const read = (name: string) => env[name]?.trim() ?? "";
  const missing = REQUIRED.filter((name) => read(name) === "");
  const extra = OPTIONAL.filter((name) => read(name) !== "");
  if (missing.length === REQUIRED.length && extra.length === 0) {
    return undefined;
  }
  if (missing.length > 0) {
    throw new Error(
      `Signing in with GitHub needs ${missing.join(" and ")} too. ` +
        `Set ${REQUIRED.join(", ")} together, or none of them${extra.length === 0 ? "" : ` and no ${extra.join(" or ")}`} to sign in with passwords`,
    );
  }
  for (const name of ["REINCARN8_GITHUB_CLIENT_ID", "REINCARN8_GITHUB_CLIENT_SECRET"]) {
    if (!/^[\x21-\x7e]+$/.test(read(name))) {
      throw new Error(`Invalid ${name} value: it has a space or a character that is not ASCII. Copy it again from GitHub`);
    }
  }
  return {
    clientId: read("REINCARN8_GITHUB_CLIENT_ID"),
    clientSecret: read("REINCARN8_GITHUB_CLIENT_SECRET"),
    publicUrl: parsePublicUrl(read("REINCARN8_PUBLIC_URL")),
    signUp: parseSignUp(read("REINCARN8_SIGN_UP")),
    termsUrl: parsePageUrl(read, "REINCARN8_TERMS_URL"),
    privacyUrl: parsePageUrl(read, "REINCARN8_PRIVACY_URL"),
  };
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
      `Invalid REINCARN8_PUBLIC_URL value: ${value} (expected scheme, host and port only, such as https://app.example.com, ` +
        `with no path or trailing slash${web === undefined ? "" : `; did you mean ${web.origin}?`})`,
    );
  }
  if (web.protocol === "http:" && !LOCAL_HOSTS.has(web.hostname)) {
    throw new Error(`Invalid REINCARN8_PUBLIC_URL value: ${value} (expected https: over http, anyone on the way could take a session over)`);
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
