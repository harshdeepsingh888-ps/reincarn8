import type { Pool } from "pg";

import type { WorkspaceLimits } from "../../config/limits";
import { ConflictError, UnavailableError } from "../../shared/errors";
import type { User } from "../accounts/accounts.repo";
import { DAYS_AFTER_PLAN } from "../usage/usage.repo";
import { PolarError, type Polar, type PolarProduct, type PolarState } from "./polar";

/** Someone's plan, and what the paid one gives and costs. */
export interface Plan {
  paid: boolean;
  /** When it renews, or with `ends` when it ends; null for who pays nothing. */
  renewsAt: string | null;
  ends: boolean;
  /** For who has stopped paying: until when the runs stay that only the paid plan keeps. Null once they are gone, or if there are none such. */
  keptUntil: string | null;
  offer: {
    /** What the operator called it at Polar. Null, like the price, while Polar does not say. */
    name: string | null;
    price: PolarProduct["price"];
    limits: WorkspaceLimits;
    /** After how many days a run is deleted; null when that is as without the plan. */
    keptDays: number | null;
  };
}

/** Selling a paid plan, which counts for every workspace a person owns. Polar decides who pays; `plans` keeps what it last said. */
export interface PlansService {
  of(user: User): Promise<Plan>;
  /** Asks Polar, for someone who is back from paying: its message can take a while. */
  check(user: User): Promise<Plan>;
  /** Polar's page to pay on. Throws a ConflictError for who pays already. */
  checkout(user: User): Promise<string>;
  /** Polar's page to change or cancel what they pay. */
  portal(user: User): Promise<string>;
  /** Keeps what a message from Polar said. */
  noticed(state: PolarState): Promise<void>;
  /**
   * Asks about everyone who should have renewed by now, for messages that
   * never came. Never throws.
   */
  checkOverdue(): Promise<void>;
}

/** For how long the plan's name and price are good; and for how long Polar is not asked again when it did not say. */
const PRODUCT_MS = 10 * 60_000;
const NO_PRODUCT_MS = 60_000;

/** A renewal takes Polar a while: a card can need another try. */
const OVERDUE = "renews_at < now() - interval '1 day'";

interface Row {
  customerId: string;
  paid: boolean;
  renewsAt: Date | null;
  ends: boolean;
  keptUntil: Date | null;
}

export interface PlansOptions {
  polar: Polar;
  limits: WorkspaceLimits;
  /** After how many days a run is deleted when its workspace's owner pays; null when that is as for everyone. */
  keptDays?: number | null;
  /** Of this server, for the way back. */
  publicUrl: string;
  now?: () => number;
}

export function createPlansService(pool: Pool, { polar, limits, keptDays = null, publicUrl, now = Date.now }: PlansOptions): PlansService {
  const usagePage = `${publicUrl}/settings/usage`;
  let product: { is: PolarProduct | undefined; until: number } | undefined;

  async function rowOf({ id }: User): Promise<Row | undefined> {
    const { rows } = await pool.query<Row>(
      `SELECT customer_id AS "customerId", paid, renews_at AS "renewsAt", ends,
         CASE WHEN NOT paid AND stopped_at > now() - interval '${DAYS_AFTER_PLAN} days' THEN stopped_at + interval '${DAYS_AFTER_PLAN} days' END AS "keptUntil"
       FROM plans WHERE user_id = $1`,
      [id],
    );
    return rows[0];
  }

  /** A page without a price is better than none. */
  async function offered(): Promise<PolarProduct | undefined> {
    if (product === undefined || now() >= product.until) {
      try {
        product = { is: await polar.product(), until: now() + PRODUCT_MS };
      } catch (error) {
        console.error(`Reading the paid plan from Polar failed: ${describe(error)}`);
        product = { is: product?.is, until: now() + NO_PRODUCT_MS };
      }
    }
    return product.is;
  }

  async function of(user: User): Promise<Plan> {
    const [row, is] = await Promise.all([rowOf(user), offered()]);
    return {
      paid: row?.paid ?? false,
      renewsAt: row?.renewsAt?.toISOString() ?? null,
      ends: row?.ends ?? false,
      keptUntil: keptDays === null ? null : (row?.keptUntil?.toISOString() ?? null),
      offer: { name: is?.name ?? null, price: is?.price ?? null, limits, keptDays },
    };
  }

  async function keep({ customerId, paid, renewsAt, ends, asOf }: PolarState): Promise<boolean> {
    const { rowCount } = await pool.query(
      `UPDATE plans SET paid = $2, renews_at = $3, ends = $4, as_of = $5,
         stopped_at = CASE WHEN $2 THEN NULL WHEN paid THEN now() ELSE stopped_at END
       WHERE customer_id = $1 AND as_of <= $5`,
      [customerId, paid, renewsAt, ends, asOf],
    );
    return rowCount !== 0;
  }

  /** Does what needs Polar. The person hears only that it did not work. */
  async function atPolar<T>(what: () => Promise<T>): Promise<T> {
    try {
      return await what();
    } catch (error) {
      if (!(error instanceof PolarError)) {
        throw error;
      }
      console.error(`Polar failed: ${error.message}`);
      throw new UnavailableError("Polar, which takes the payments, did not answer as it should. Try again in a minute.");
    }
  }

  return {
    of,

    async check(user) {
      const row = await rowOf(user);
      if (row !== undefined) {
        await keep(await atPolar(() => polar.stateOf(row.customerId)));
      }
      return of(user);
    },

    async checkout(user) {
      const paying = () => new ConflictError("PAYS_ALREADY", "You are on this plan already.");
      const row = await rowOf(user);
      if (row?.paid === true) {
        throw paying();
      }
      const owned = await pool.query("SELECT 1 FROM workspace_members WHERE user_id = $1 AND role = 'owner' LIMIT 1", [user.id]);
      if (owned.rows.length === 0) {
        throw new ConflictError("OWNS_NOTHING", "A plan counts for the workspaces you own, and you own none. Make one first.");
      }
      return atPolar(async () => {
        const customerId = row?.customerId ?? (await polar.customerFor(user));
        if (row === undefined) {
          const made = await pool.query("INSERT INTO plans (user_id, customer_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [user.id, customerId]);
          // Two clicks at once are one person; another person has had this address before.
          if (made.rowCount === 0 && (await rowOf(user))?.customerId !== customerId) {
            throw new ConflictError("ADDRESS_TAKEN", `Another account here has a plan with ${user.email}. Change your primary address at GitHub, sign in again, and try once more.`);
          }
        }
        // They may have paid in another tab, or before this server knew them.
        const state = await polar.stateOf(customerId);
        await keep(state);
        if (state.paid) {
          throw paying();
        }
        return polar.checkoutUrl(customerId, { success: `${usagePage}?paid`, back: usagePage });
      });
    },

    async portal(user) {
      const row = await rowOf(user);
      if (row === undefined) {
        throw new ConflictError("PAYS_NOTHING", "You have no paid plan.");
      }
      return atPolar(() => polar.portalUrl(row.customerId, usagePage));
    },

    async noticed(state) {
      if (!(await keep(state)) && state.paid) {
        const known = await pool.query("SELECT 1 FROM plans WHERE customer_id = $1", [state.customerId]);
        if (known.rows.length === 0) {
          console.warn(`Polar's customer ${state.customerId} pays for the plan, and has no account here (any more). Cancel their subscription at Polar.`);
        }
      }
    },

    async checkOverdue() {
      const failed = (what: string, error: unknown) => console.error(`Asking Polar ${what} still pays failed: ${describe(error)}`);
      try {
        const { rows } = await pool.query<{ customerId: string }>(`SELECT customer_id AS "customerId" FROM plans WHERE paid AND ${OVERDUE}`);
        for (const { customerId } of rows) {
          try {
            await keep(await polar.stateOf(customerId));
          } catch (error) {
            // One that Polar has no answer for, such as a customer deleted there, is no reason to skip the others.
            failed(`whether ${customerId}`, error);
          }
        }
      } catch (error) {
        failed("who", error);
      }
    },
  };
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

const DAY_MS = 24 * 3_600_000;

/** At start, when messages may have been missed, and once a day. */
export function startPlanChecks(plans: Pick<PlansService, "checkOverdue">): void {
  void plans.checkOverdue();
  setInterval(() => void plans.checkOverdue(), DAY_MS).unref();
}
