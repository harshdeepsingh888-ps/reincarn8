-- Who pays for what they record, on a server that sells a plan through Polar
-- (src/modules/billing/). A plan is a person's: it counts for every workspace
-- they own. What Polar last said is kept here, so that recording a run never
-- waits for Polar.

CREATE TABLE plans (
  user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  -- Who they are at Polar. Made when they first go to pay.
  customer_id TEXT NOT NULL UNIQUE,
  paid BOOLEAN NOT NULL DEFAULT false,
  -- When what they paid for ends: then it renews, or with "ends" it does not.
  renews_at TIMESTAMPTZ,
  ends BOOLEAN NOT NULL DEFAULT false,
  -- Since when they pay no more, for someone who did. What the plan kept longer
  -- stays a while after that (REINCARN8_PAID_RETENTION_DAYS).
  stopped_at TIMESTAMPTZ,
  -- When Polar said this, by its own clock. Its messages can come out of order.
  as_of TIMESTAMPTZ NOT NULL DEFAULT '-infinity'
);
