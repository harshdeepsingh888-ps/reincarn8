import type { SpanOutlineNode } from "../api/types";
import { formatTokens } from "../lib/format";
import type { ReplayPlan, ReplayRefusal } from "../lib/replay";
import { ReplayCode } from "./CodeBlock";
import { Cost } from "./Cost";
import { Dialog } from "./Dialog";
import { DocLink } from "./DocLink";
import { RecordedReplay } from "./Extras";
import { LanguageTabs, useLanguage } from "./LanguageTabs";

interface ReplayDialogProps {
  traceId: string;
  span: SpanOutlineNode;
  plan: Extract<ReplayPlan, { available: true }>;
  onClose(): void;
  /** Replaces the replay point: the dialog is then that span's. */
  onReplayFrom(spanId: string): void;
}

/**
 * "3 steps (412 tokens, $0.000085)", or "3 steps (412 tokens)" when a
 * served model call recorded no cost: an unknown cost is left out, never
 * "$0". Just "3 steps" when they recorded no tokens and their cost is 0 or
 * unknown, as with tools only. "≈$0.000085", with the price date on hover,
 * when the server estimated some of it.
 */
export function ServedSummary({ plan }: { plan: Extract<ReplayPlan, { available: true }> }) {
  const steps = `${plan.steps.toLocaleString("en-US")} ${plan.steps === 1 ? "step" : "steps"}`;
  const tokenCount = plan.inputTokens + plan.outputTokens;
  if (tokenCount === 0 && (plan.costUsd === null || plan.costUsd === 0)) {
    return <>{steps}</>;
  }
  const tokens = `${formatTokens(tokenCount)} tokens`;
  if (plan.costUsd === null) {
    return <>{`${steps} (${tokens})`}</>;
  }
  return (
    <>
      {`${steps} (${tokens}, `}
      <Cost usd={plan.costUsd} source={plan.costEstimated ? "estimated" : "reported"} />)
    </>
  );
}

/** The SDK would refuse this replay: why, and the replay point that avoids it. */
function RefusalNote({ refusal, onReplayFrom }: { refusal: ReplayRefusal } & Pick<ReplayDialogProps, "onReplayFrom">) {
  const { span, reason, count } = refusal;
  return (
    <div
      role="note"
      aria-label="Replay refused"
      className="mb-3 space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100"
    >
      <p>
        <strong>The SDK will refuse this replay.</strong> It needs the recorded result of <code>{span.name}</code>, but{" "}
        {reason}.{count > 1 && <> It is the first of {count.toLocaleString("en-US")} such steps.</>}
      </p>
      <p>
        A replay from <code>{span.name}</code> runs it live, so its recorded result is not needed.
      </p>
      <button
        type="button"
        onClick={() => onReplayFrom(span.spanId)}
        className="max-w-full break-words rounded-md border border-amber-400 bg-white px-2.5 py-1 text-left font-medium hover:bg-amber-100 dark:border-amber-700 dark:bg-transparent dark:hover:bg-amber-900/50"
      >
        Replay from {span.name} instead
      </button>
    </div>
  );
}

/**
 * How to replay this trace from the chosen span with the SDK: the code to
 * run, and what the replay will serve from the recording instead of
 * running. The code stays, with a note, when the SDK would refuse the
 * replay: this is a forecast, and the SDK decides.
 */
export function ReplayDialog({ traceId, span, plan, onClose, onReplayFrom }: ReplayDialogProps) {
  const { language, onLanguage } = useLanguage();
  return (
    <Dialog
      title={`Replay from ${span.name}`}
      onClose={onClose}
      description={
        <p>
          Run this where your agent runs, with the Reincarn8 SDK set up. Steps before this span are served from this
          recording, with no network calls and no cost; this span and everything after it run live. The replay is
          recorded as a new trace you can compare with this one.
        </p>
      }
    >
      <RecordedReplay traceId={traceId} span={span} />
      {plan.refusal !== null && <RefusalNote refusal={plan.refusal} onReplayFrom={onReplayFrom} />}
      <p className="text-sm font-medium" data-testid="replay-served">
        {plan.steps === 0 ? (
          "Nothing before this span can be served, so the whole run is live."
        ) : (
          <>
            <ServedSummary plan={plan} /> {plan.refusal === null ? "will" : "would"} be served from the recording.
          </>
        )}
      </p>
      <div className="mt-2">
        <LanguageTabs language={language} onLanguage={onLanguage}>
          <ReplayCode traceId={traceId} spanId={span.spanId} language={language} />
          <p className="text-xs text-gray-600 dark:text-gray-400">
            Side-effecting functions should be wrapped as tools: a tool that would run live with new input is blocked
            unless you list it in <code>{language === "typescript" ? "liveTools" : "live_tools"}</code>. See{" "}
            <DocLink file="REPLAY.md" />.
          </p>
        </LanguageTabs>
      </div>
    </Dialog>
  );
}
