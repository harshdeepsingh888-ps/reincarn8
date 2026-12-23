import { performance } from "node:perf_hooks";

/**
 * Whether work grows linearly, measured so a busy machine does not fail
 * it: an absolute time bound fails on a loaded PC or a noisy CI runner,
 * and a loose one stops catching the quadratic it is there for.
 *
 * Times `run(n)` and `run(factor × n)` alternately, `rounds` times each,
 * and keeps the best of each size, so load that comes and goes hits both
 * alike. At the default factor 4, linear work gives a ratio near 4 and
 * quadratic near 16, and a check fails above MAX_SCALING_RATIO; work that
 * is fast at n can use a larger factor, so one pause in a sub-millisecond
 * timing does not decide it (8: linear near 8, though large maps outgrowing
 * the caches can take it to 15 or more; quadratic near 64 and above). The strict absolute bounds stay, under REINCARN8_PERF=1, for
 * a quiet machine.
 */

/** At the default factor 4: t(4n) / t(n) above this is not linear. */
export const MAX_SCALING_RATIO = 10;

/** REINCARN8_PERF=1: also hold the absolute bounds, on a quiet machine. */
export const STRICT_PERF = process.env.REINCARN8_PERF === "1";

export interface Scaling {
  /** Best time at n, in ms. */
  small: number;
  /** Best time at factor × n, in ms. */
  large: number;
  ratio: number;
  /** The ratio this check allows. */
  limit: number;
  /** Whether the ratio is within the limit. */
  linear: boolean;
  /** For an assertion message. */
  text: string;
}

export async function scaling(
  n: number,
  run: (size: number) => unknown | Promise<unknown>,
  { factor = 4, limit = MAX_SCALING_RATIO, rounds = 3 }: { factor?: number; limit?: number; rounds?: number } = {},
): Promise<Scaling> {
  // Warm up first: a cold first run at n would raise t(n) and hide a quadratic.
  await run(n);
  let small = Number.POSITIVE_INFINITY;
  let large = Number.POSITIVE_INFINITY;
  for (let round = 0; round < rounds; round += 1) {
    small = Math.min(small, await timed(() => run(n)));
    large = Math.min(large, await timed(() => run(factor * n)));
  }
  const ratio = large / small;
  return {
    small,
    large,
    ratio,
    limit,
    linear: ratio <= limit,
    text: `t(${n}) ${small.toFixed(1)} ms, t(${factor * n}) ${large.toFixed(1)} ms, ratio ${ratio.toFixed(2)} (at most ${limit})`,
  };
}

async function timed(run: () => unknown | Promise<unknown>): Promise<number> {
  const started = performance.now();
  await run();
  return performance.now() - started;
}
