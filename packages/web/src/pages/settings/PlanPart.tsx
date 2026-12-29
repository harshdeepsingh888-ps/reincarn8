import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";

import { usePlan } from "../../api/queries";
import { ErrorState } from "../../components/ErrorState";
import { FormProblem } from "../../components/TextField";
import { useConnection } from "../../connection/ConnectionProvider";
import { formatDate } from "../../lib/format";
import { goTo } from "../../lib/go-to";
import { offerInWords, priceInWords } from "../../lib/plan";
import { useAction } from "../../lib/use-form";
import { Done, Loading } from "./parts";

const partClass = "flex max-w-[640px] flex-col items-start gap-3 border-t border-gray-200 pt-5 dark:border-gray-800";
const quiet = "text-gray-600 dark:text-gray-400";

/** What a workspace is on, for a member: the plan is its owner's. */
export function PlanOfWorkspace({ paid, name }: { paid: boolean; name: string }) {
  return (
    <section className={partClass}>
      <h2 className="text-[22px]">Plan</h2>
      <p className={quiet}>{paid ? `${name} is on its owner’s paid plan.` : `${name} is on the free plan. Its owner can get it more room with the paid one.`}</p>
    </section>
  );
}

/** For how long someone who is back from paying waits here for Polar to say so. */
const WAIT_MS = 60_000;

/** Someone's own plan: what they are on, what more they could have, and the way to Polar, which takes the money. */
export function PlanPart() {
  const { accountApi } = useConnection();
  // Polar sends people back to here at once, and says that they paid a little later.
  const [query, setQuery] = useSearchParams();
  const back = query.has("paid");
  const [waited, setWaited] = useState(false);
  const [thanks, setThanks] = useState(false);
  const plan = usePlan({ untilPaid: back && !waited });
  const action = useAction();
  const paid = plan.data?.paid === true;

  useEffect(() => {
    if (back && !waited) {
      const timer = setTimeout(() => setWaited(true), WAIT_MS);
      return () => clearTimeout(timer);
    }
  }, [back, waited]);
  useEffect(() => {
    if (back && paid) {
      setThanks(true);
      setQuery({}, { replace: true });
    }
  }, [back, paid, setQuery]);

  if (plan.data === undefined) {
    return plan.isError ? <ErrorState title="Could not load the plan" error={plan.error} what="The plan" onRetry={() => void plan.refetch()} /> : <Loading />;
  }
  const { renewsAt, ends, keptUntil, offer } = plan.data;
  const name = offer.name ?? "the paid plan";
  const leaveFor = (url: () => Promise<string>) => () => action.run(async () => goTo(await url()));
  return (
    <section className={partClass}>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h2 className="text-[22px]">Plan</h2>
        <Done>{thanks ? "Thank you! It counts from now on." : ""}</Done>
      </div>
      {paid ? (
        <>
          <p>
            You’re on <strong className="font-semibold">{name}</strong>
            {renewsAt === null ? "." : ends ? `, until ${formatDate(renewsAt)}. After that your workspaces are on the free plan.` : `, which renews on ${formatDate(renewsAt)}.`}
          </p>
          <p className={quiet}>
            Every workspace you own has {offerInWords(offer)}.{ends && offer.keptDays !== null && " Runs that only this plan keeps stay for 30 days after it ends."}
          </p>
          <FormProblem>{action.problem}</FormProblem>
          <button type="button" aria-disabled={action.busy} onClick={leaveFor(accountApi.portalUrl)} className="key">
            {ends ? "Keep the plan" : "Manage the plan"}
          </button>
          <p className={`text-sm ${quiet}`}>At Polar, which takes the payments. Your invoices and your card are there, too{ends ? "." : ", and where you cancel."}</p>
        </>
      ) : back ? (
        <>
          <p role="status">
            {waited
              ? "Polar has not said yet that the payment went through. The plan starts by itself once it does, mostly within minutes."
              : "Waiting for Polar to say that the payment went through…"}
          </p>
          {waited && (
            <button type="button" onClick={() => setWaited(false)} className="key">
              Ask Polar again
            </button>
          )}
        </>
      ) : (
        <>
          <p>
            You’re on the free plan. With <strong className="font-semibold">{name}</strong> every workspace you own has {offerInWords(offer)}.
          </p>
          {keptUntil !== null && (
            <p>
              The runs that only your last plan kept are deleted on {formatDate(keptUntil)}. Upgrade to keep them, or download them below.
            </p>
          )}
          <FormProblem>{action.problem}</FormProblem>
          <button type="button" aria-disabled={action.busy} onClick={leaveFor(accountApi.checkoutUrl)} className="key go">
            {offer.price === null ? "Upgrade" : `Upgrade for ${priceInWords(offer.price)}`}
          </button>
          <p className={`text-sm ${quiet}`}>
            You pay at Polar, which gets your email address for it. It shows the full amount, with any tax, before you pay, and you can cancel whenever you like.
          </p>
        </>
      )}
    </section>
  );
}
