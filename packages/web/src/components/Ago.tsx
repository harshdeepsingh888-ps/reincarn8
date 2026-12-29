import { formatRelativeTime, formatTimestamp } from "../lib/format";
import { useNow } from "../lib/use-now";

/** A time in words, in full on hover. Never ahead of now, should the server's clock be. */
export function Ago({ time }: { time: string }) {
  const now = Math.max(useNow(), Date.parse(time));
  return (
    <time dateTime={time} title={formatTimestamp(time)}>
      {formatRelativeTime(time, now)}
    </time>
  );
}
