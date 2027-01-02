import type { SignInSettings } from "./sign-in-settings";
import { parseDays } from "../modules/retention/retention";
import { parsePaidLimits, type WorkspaceLimits } from "./limits";

/** A paid plan, sold through Polar (https://polar.sh). Read once at start, like every other setting. */
export interface PolarSettings {
  accessToken: string;
  webhookSecret: string;
  /** The subscription people buy. */
  productId: string;
  /** Polar's test server, where nobody pays with real money. */
  sandbox: boolean;
  /** Of a workspace whose owner pays. */
  limits: WorkspaceLimits;
  /** After how many days its runs are deleted; null when that is as for everyone. */
  retentionDays: number | null;
}

/** What a workspace has without paying. */
export interface FreePlan {
  limits: WorkspaceLimits;
  /** REINCARN8_RETENTION_DAYS; null for runs that are kept forever. */
  retentionDays: number | null;
}

const REQUIRED = ["REINCARN8_POLAR_ACCESS_TOKEN", "REINCARN8_POLAR_WEBHOOK_SECRET", "REINCARN8_POLAR_PRODUCT_ID"] as const;
/** These do nothing without the others. */
const OPTIONAL = ["REINCARN8_POLAR_SERVER", "REINCARN8_PAID_STEPS_PER_MONTH", "REINCARN8_PAID_STORAGE_MB", "REINCARN8_PAID_RETENTION_DAYS"] as const;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Undefined when none of the settings is there: the server sells nothing.
 * Whatever would take money and give nothing for it throws. No message
 * repeats a secret.
 */
export function parsePolarSettings(env: NodeJS.ProcessEnv, signIn: SignInSettings | undefined, free: FreePlan): PolarSettings | undefined {
  const read = (name: string) => env[name]?.trim() ?? "";
  const missing = REQUIRED.filter((name) => read(name) === "");
  const extra = OPTIONAL.filter((name) => read(name) !== "");
  if (missing.length === REQUIRED.length && extra.length === 0) {
    return undefined;
  }
  if (missing.length > 0) {
    throw new Error(`A paid plan needs ${missing.join(" and ")} too. Set ${REQUIRED.join(", ")} together, or none of the settings for one`);
  }
  if (signIn === undefined) {
    throw new Error("A paid plan needs people to sign in with GitHub or Google. Set REINCARN8_GITHUB_CLIENT_ID or REINCARN8_GOOGLE_CLIENT_ID and the settings beside it too");
  }
  for (const name of ["REINCARN8_POLAR_ACCESS_TOKEN", "REINCARN8_POLAR_WEBHOOK_SECRET"]) {
    if (!/^[\x21-\x7e]+$/.test(read(name))) {
      throw new Error(`Invalid ${name} value: it has a space or a character that is not ASCII. Copy it again from Polar`);
    }
  }
  const productId = read("REINCARN8_POLAR_PRODUCT_ID");
  if (!UUID.test(productId)) {
    throw new Error(`Invalid REINCARN8_POLAR_PRODUCT_ID value: ${productId} (expected the product's ID from Polar, such as 1a2b3c4d-0000-4000-8000-123456789abc)`);
  }
  const retentionDays = parsePaidDays(read("REINCARN8_PAID_RETENTION_DAYS"), free.retentionDays);
  return {
    accessToken: read("REINCARN8_POLAR_ACCESS_TOKEN"),
    webhookSecret: read("REINCARN8_POLAR_WEBHOOK_SECRET"),
    productId: productId.toLowerCase(),
    sandbox: parseServer(read("REINCARN8_POLAR_SERVER")),
    limits: parsePaidLimits(env, free.limits, retentionDays !== null),
    retentionDays,
  };
}

function parsePaidDays(value: string, free: number | null): number | null {
  if (value === "") {
    return null;
  }
  const days = parseDays(value, "REINCARN8_PAID_RETENTION_DAYS", 1);
  if (free === null || days <= free) {
    throw new Error(
      `Invalid REINCARN8_PAID_RETENTION_DAYS value: ${value} (${free === null ? "without REINCARN8_RETENTION_DAYS every run is kept forever" : `expected more than the ${free} of REINCARN8_RETENTION_DAYS`})`,
    );
  }
  return days;
}

function parseServer(value: string): boolean {
  const text = value.toLowerCase();
  if (text === "" || text === "production") {
    return false;
  }
  if (text === "sandbox") {
    return true;
  }
  throw new Error(`Invalid REINCARN8_POLAR_SERVER value: ${value} (expected production or sandbox)`);
}
