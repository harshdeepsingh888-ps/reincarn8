import { useId, useMemo, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";

import { useTrends } from "../api/queries";
import type { RunNumbers, Trends } from "../api/types";
import { ErrorState } from "../components/ErrorState";
import { LimitNotice } from "../components/LimitNotice";
import { PageHead } from "../components/PageHead";
import { TimeChart, type Series } from "../components/TimeChart";
import { TimeFilter } from "../components/TimeFilter";
import { useSignedIn } from "../connection/ConnectionProvider";
import { formatCost, formatDuration } from "../lib/format";
import { LIST_PATH } from "../lib/list-path";
import { usePageTitle } from "../lib/page-title";
import { PATHS } from "../lib/paths";
import { dayOf, readTimeRange, writeTimeRange, type TimeRange } from "../lib/time-range";
import { inSlots, slotsOf, TRENDS_SINCE, trendTimes, type Slot, type TrendTimes } from "../lib/trends";
import { amount } from "../lib/words";
import { cell, fromMd, headCell, SettingsTable } from "./settings/parts";

const number = (value: number) => value.toLocaleString("en-US");
const share = (some: number, all: number) => {
  const percent = (some / all) * 100;
  return `${percent === 0 || percent >= 10 ? Math.round(percent) : percent.toFixed(1)}%`;
};

/** How many of the runs someone or some code said were good or bad. */
const marked = ({ good = 0, bad = 0 }: RunNumbers) => good + bad;
/** How many of those were good. */
const goodShare = (numbers: RunNumbers) => (marked(numbers) === 0 ? "—" : share(numbers.good ?? 0, marked(numbers)));

const linkClass = "text-indigo-600 underline dark:text-indigo-400";

const FAILED = { fill: "fill-red-600 dark:fill-red-500", stroke: "stroke-red-600 dark:stroke-red-500", key: "bg-red-600 dark:bg-red-500" };
const MAIN = { fill: "fill-indigo-500", stroke: "stroke-indigo-500", key: "bg-indigo-500" };
const SLOW = { fill: "fill-amber-600", stroke: "stroke-amber-600", key: "bg-amber-600" };

/** How the project's runs go: how many, how many fail, what they cost and how long they take, over a while. */
export function TrendsPage() {
  usePageTitle("Trends");
  const agentId = useId();
  const [params, setParams] = useSearchParams();
  const read = readTimeRange(params);
  const { from, to } = read;
  const since = read.since ?? (from === null && to === null ? TRENDS_SINCE : null);
  const range = useMemo(() => ({ since, from, to }), [since, from, to]);
  const agent = params.get("agent");
  // "Now" is when the time was chosen, or each render would ask for another.
  const { times, slots } = useMemo(() => {
    const now = Date.now();
    const chosen = trendTimes(range, now);
    return { times: chosen, slots: slotsOf(chosen, now) };
  }, [range]);
  const trends = useTrends(times, agent);
  const change = (update: (next: URLSearchParams) => void) =>
    setParams((before) => {
      const next = new URLSearchParams(before);
      update(next);
      return next;
    });

  return (
    <div className="flex flex-col gap-6">
      <LimitNotice />
      <PageHead
        title="Trends"
        action={
          <>
            <TimeFilter range={range} choices={["24h", "7d", "30d", "90d"]} onChange={(next) => change((address) => writeTimeRange(address, next))} />
            <label htmlFor={agentId} className="sr-only">
              Which runs
            </label>
            <select
              id={agentId}
              value={agent ?? ""}
              onChange={({ target: { value } }) => change((address) => (value === "" ? address.delete("agent") : address.set("agent", value)))}
              className="h-9 max-w-60 truncate rounded-md border border-gray-500 bg-white px-2 text-sm font-semibold dark:bg-gray-900"
            >
              <option value="">Every agent</option>
              {[...new Set([...(agent === null ? [] : [agent]), ...(trends.data?.names ?? []).flatMap(({ name }) => (name === null ? [] : [name]))])].map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </>
        }
      />
      {trends.data !== undefined ? (
        <div className={`flex flex-col gap-9 ${trends.isPlaceholderData ? "opacity-60" : ""}`} aria-busy={trends.isPlaceholderData}>
          <Shown trends={trends.data} slots={slots} times={times} range={range} agent={agent} />
        </div>
      ) : trends.isError ? (
        <ErrorState title="Could not load the trends" error={trends.error} what="Trends" onRetry={() => void trends.refetch()} />
      ) : (
        <p role="status" className="py-8 text-sm text-gray-600 dark:text-gray-400">
          Counting the runs…
        </p>
      )}
    </div>
  );
}

function Shown({ trends, slots, times, range, agent }: { trends: Trends; slots: readonly Slot[]; times: TrendTimes; range: TimeRange; agent: string | null }) {
  const signedIn = useSignedIn() !== null;
  const { total, before, names, nameCount, replays } = trends;
  const placed = inSlots(slots, trends.buckets);
  const values = (of: (numbers: RunNumbers) => number | null) => placed.map((numbers) => (numbers === undefined ? null : of(numbers)));
  const runs: Series[] = [
    { name: "Failed", values: values(({ failed }) => failed), color: FAILED },
    { name: "OK", values: values(({ runs: all, failed }) => all - failed), color: MAIN },
  ];
  const cost: Series[] = [{ name: "Cost", values: values(({ costUsd }) => costUsd), color: MAIN }];
  const duration: Series[] = [
    { name: "Typical", values: values(({ medianMs }) => medianMs), color: MAIN },
    { name: "Slow", values: values(({ p95Ms }) => p95Ms), color: SLOW },
  ];
  const withTime = (more: Record<string, string>, of: TimeRange = range) => {
    const address = new URLSearchParams(more);
    writeTimeRange(address, of);
    return address.toString();
  };
  const list = (more: Record<string, string>, of?: TimeRange) => `${LIST_PATH}?${withTime(more, of)}`;
  const named: Record<string, string> = agent === null ? {} : { q: agent };
  const left = replays === 0 ? "" : ` ${amount(replays, "replay")} ${replays === 1 ? "is" : "are"} not counted.`;

  if (total.runs === 0) {
    return (
      <p className="py-12 text-center text-sm">
        No {agent === null ? "runs" : `runs of ${agent}`} started in this time.{left}
      </p>
    );
  }
  const was = before.runs === 0 ? null : before;
  // Nothing about good and bad to who does not use it.
  const withGood = marked(total) > 0;
  const bad = total.bad ?? 0;
  const alerts = signedIn && (
    <>
      {" "}
      <Link to={PATHS.alerts} className={linkClass}>
        Get a message when runs fail or cost too much
      </Link>
      .
    </>
  );
  return (
    <>
      <div className="flex flex-col gap-3">
        <dl className={`grid grid-cols-2 gap-x-8 gap-y-5 ${withGood ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}>
          <Figure name="Runs" value={number(total.runs)} was={was && number(was.runs)}>
            <Link to={list(named)} className={linkClass}>
              See the runs
            </Link>
          </Figure>
          <Figure name="Failed" value={share(total.failed, total.runs)} was={was && share(was.failed, was.runs)}>
            {total.failed > 0 && (
              <Link to={list({ ...named, status: "error" })} className={linkClass}>
                See the {number(total.failed)} that failed
              </Link>
            )}
          </Figure>
          {withGood && (
            <Figure name="Good" value={goodShare(total)} was={was !== null && marked(was) > 0 ? goodShare(was) : null}>
              {bad > 0 && (
                <Link to={list({ ...named, score: "bad" })} className={linkClass}>
                  See the {number(bad)} bad
                </Link>
              )}
            </Figure>
          )}
          <Figure name="Cost" value={formatCost(total.costUsd)} was={was && formatCost(was.costUsd)} />
          <Figure name="Typical time" value={formatDuration(total.medianMs)} was={was && formatDuration(was.medianMs)} />
        </dl>
        <p className="max-w-[75ch] text-[13px] text-gray-600 dark:text-gray-400">
          {was === null ? "There are no runs in the same length of time before this one to compare with." : "“Was” is the same length of time, right before this one."}
          {withGood && ` Good is of the ${amount(marked(total), "run")} marked as good or bad.`}
          {total.runsWithoutCost > 0 && ` The cost is without ${amount(total.runsWithoutCost, "run")} whose model has no known price.`}
          {left}
          {alerts}
        </p>
      </div>
      <TimeChart title="Runs" kind="columns" slots={slots} series={runs} format={number} whole />
      <div className="grid gap-9 lg:grid-cols-2">
        <TimeChart title="Cost" kind="columns" slots={slots} series={cost} format={formatCost} note={(index) => (placed[index] === undefined ? null : amount(placed[index].runs, "run"))} />
        <TimeChart title="Time a run takes" kind="lines" slots={slots} series={duration} format={formatDuration} note={(index) => (placed[index] === undefined ? null : amount(placed[index].runs, "run"))}>
          <p className="text-[13px] text-gray-600 dark:text-gray-400">Half the runs take the typical time or less. One in 20 takes longer than the slow one.</p>
        </TimeChart>
      </div>
      {agent === null && (
        <section className="flex flex-col gap-2.5">
          <h2 className="text-[22px]">By agent</h2>
          <NumbersTable
            caption="The runs of each agent"
            first="Agent"
            withGood={withGood}
            rows={names.map((numbers) => ({
              key: numbers.name ?? "",
              name: numbers.name ?? <span className="italic">Unnamed runs</span>,
              to: numbers.name === null ? null : `${PATHS.trends}?${withTime({ agent: numbers.name })}`,
              numbers,
            }))}
          />
          {nameCount > names.length && (
            <p className="text-[13px] text-gray-600 dark:text-gray-400">
              The {names.length} with the most runs, of {number(nameCount)}.
            </p>
          )}
        </section>
      )}
      <details>
        <summary className="w-fit cursor-pointer font-semibold">The charts as a table</summary>
        <div className="mt-2.5">
          <NumbersTable
            caption={`The runs of each ${times.by}`}
            first={times.by === "day" ? "Day" : "Hour"}
            withGood={withGood}
            rows={slots
              .map(({ start, long }, index) => {
                const day = dayOf(start.getTime());
                return {
                  key: start.toISOString(),
                  name: long,
                  to: times.by === "day" && placed[index] !== undefined ? list(named, { since: null, from: day, to: day }) : null,
                  numbers: placed[index],
                };
              })
              .reverse()}
          />
        </div>
      </details>
    </>
  );
}

function Figure({ name, value, was, children }: { name: string; value: string; was: string | null; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-sm font-semibold text-gray-600 dark:text-gray-400">{name}</dt>
      <dd className="text-[32px] leading-tight font-semibold">{value}</dd>
      <dd className="flex flex-wrap gap-x-3 text-sm text-gray-600 dark:text-gray-400">
        {was !== null && <span>was {was}</span>}
        {children}
      </dd>
    </div>
  );
}

interface NumbersTableRow {
  key: string;
  name: ReactNode;
  to: string | null;
  numbers: RunNumbers | undefined;
}

function NumbersTable({ caption, first, withGood, rows }: { caption: string; first: string; withGood: boolean; rows: readonly NumbersTableRow[] }) {
  const right = "text-right tabular-nums";
  return (
    <SettingsTable
      caption={caption}
      head={
        <>
          <th scope="col" className={headCell}>{first}</th>
          <th scope="col" className={`${headCell} ${right}`}>Runs</th>
          <th scope="col" className={`${headCell} ${right}`}>Failed</th>
          {withGood && <th scope="col" className={`${headCell} ${right}`}>Good</th>}
          <th scope="col" className={`${headCell} ${right}`}>Cost</th>
          <th scope="col" className={`${headCell} ${fromMd} ${right}`}>Typical time</th>
          <th scope="col" className={`${headCell} ${fromMd} ${right}`}>Slow</th>
        </>
      }
    >
      {rows.map(({ key, name, to, numbers }) => (
        <tr key={key}>
          <th scope="row" className={`${cell} font-semibold wrap-anywhere`}>
            {to === null ? (
              name
            ) : (
              <Link to={to} className={linkClass}>
                {name}
              </Link>
            )}
          </th>
          <td className={`${cell} ${right}`}>{number(numbers?.runs ?? 0)}</td>
          <td className={`${cell} ${right}`}>{numbers === undefined ? "—" : numbers.failed === 0 ? "0" : `${number(numbers.failed)} (${share(numbers.failed, numbers.runs)})`}</td>
          {withGood && (
            <td className={`${cell} ${right}`}>{numbers === undefined || marked(numbers) === 0 ? "—" : `${goodShare(numbers)} of ${number(marked(numbers))}`}</td>
          )}
          <td className={`${cell} ${right}`}>{formatCost(numbers?.costUsd)}</td>
          <td className={`${cell} ${fromMd} ${right}`}>{formatDuration(numbers?.medianMs)}</td>
          <td className={`${cell} ${fromMd} ${right}`}>{formatDuration(numbers?.p95Ms)}</td>
        </tr>
      ))}
    </SettingsTable>
  );
}
