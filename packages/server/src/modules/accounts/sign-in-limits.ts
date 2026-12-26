import type { Request } from "express";

import { addressKey, RecentSet, TokenBuckets, type RateLimitClock } from "../../middleware/rate-limit";
import { hashToken } from "./tokens";
import { NotFoundError, RateLimitedError, UnauthorizedError, ValidationError } from "../../shared/errors";

/** Wrong passwords, codes and links a minute: per address, and per account from all addresses together. */
export const DEFAULT_WRONG_SIGN_INS_PER_MINUTE = 10;
/** How long an address that signed in to an account keeps a count of its own for it. */
const KNOWN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface SignInLimitSettings {
  wrongPerMinute?: number;
  /** For tests. */
  clock?: RateLimitClock;
}

/**
 * The limit on guessing passwords, setup codes and links. An attempt takes a
 * token before anything is looked up or hashed, and gets it back unless the
 * attempt was wrong, so only wrong ones count and at most the limit's worth
 * run at once.
 *
 * The count per account would let anyone lock its owner out by guessing, so
 * an address that signed in to the account before has a count of its own.
 */
export class SignInLimits {
  private readonly wrong: TokenBuckets;
  private readonly known: RecentSet;

  constructor(settings: SignInLimitSettings = {}) {
    this.wrong = new TokenBuckets(settings.wrongPerMinute ?? DEFAULT_WRONG_SIGN_INS_PER_MINUTE, { clock: settings.clock });
    this.known = new RecentSet(KNOWN_TTL_MS, { clock: settings.clock });
  }

  /** `account` is the email signed in with, or the account's id; absent for a code or a link. */
  async attempt<T>(request: Request, account: string | undefined, work: () => Promise<T>): Promise<T> {
    const address = addressKey(request.ip);
    // Hashed: a key of one length, whatever was typed.
    const accountKey = account === undefined ? undefined : `account ${hashToken(account)}`;
    const pair = accountKey === undefined ? undefined : `${accountKey} from ${address}`;
    const keys =
      pair !== undefined && this.known.has(pair)
        ? [pair]
        : [`address ${address}`, ...(accountKey === undefined ? [] : [accountKey])];

    const charged: string[] = [];
    const giveBack = () => charged.forEach((key) => this.wrong.refund(key));
    for (const key of keys) {
      const taken = this.wrong.take(key);
      if (!taken.ok) {
        giveBack();
        throw new RateLimitedError(
          `Too many wrong attempts (the limit is ${this.wrong.perMinute} a minute); try again in ${taken.retryAfterSeconds} s`,
          taken.retryAfterSeconds,
        );
      }
      charged.push(taken.charged);
    }

    try {
      const result = await work();
      giveBack();
      if (pair !== undefined) {
        this.known.add(pair);
      }
      return result;
    } catch (error) {
      if (!(error instanceof UnauthorizedError || error instanceof ValidationError || error instanceof NotFoundError)) {
        giveBack();
      }
      throw error;
    }
  }
}
