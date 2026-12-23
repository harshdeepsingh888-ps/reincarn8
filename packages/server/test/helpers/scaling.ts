import { performance } from "node:perf_hooks";

/**
 * Whether work grows linearly, measured so a busy machine does not fail
 * it: an absolute time bound fails on a loaded PC or a noisy CI runner,
 * and a loose one stops catching the quadratic it is there for.
 *
 * Times `run(n)` and `run(4n)` alternately, `rounds` times each, and keeps
 * the best of each size, so load that comes and goes hits both alike.
 * Linear work gives a ratio near 4 and quadratic near 16; a check fails
 * above MAX_SCALING_RATIO. The strict absolute bounds stay, under
 * REINCARN8_PERF=1, for a quiet machine.
 */

/** t(4n) / t(n) above this is not linear. */
export const MAX_SCALING_RATIO = 10;

/** REINCARN8_PERF=1: also hold the absolute bounds, on a quiet machine. */
export const STRICT_PERF = process.env.REINCARN8_PERF === "1";

export interface Scaling {
  /** Best time at n, in ms. */
  small: number;
  /** Best time at 4n, in ms. */
  large: number;
  ratio: number;
  /** For an assertion message. */
  text: string;
}

export async function scaling(
  n: number,
  run: (size: number) => unknown | Promise<unknown>,
  rounds = 3,
): Promise<Scaling> {
  // Warm up first: a cold first run at n would raise t(n) and hide a quadratic.
  await run(n);
  let small = Number.POSITIVE_INFINITY;
  let large = Number.POSITIVE_INFINITY;
  for (let round = 0; round < rounds; round += 1) {
    small = Math.min(small, await timed(() => run(n)));
    large = Math.min(large, await timed(() => run(4 * n)));
  }
  const ratio = large / small;
  return {
    small,
    large,
    ratio,
    text: `t(${n}) ${small.toFixed(1)} ms, t(${4 * n}) ${large.toFixed(1)} ms, ratio ${ratio.toFixed(2)} (at most ${MAX_SCALING_RATIO})`,
  };
}

async function timed(run: () => unknown | Promise<unknown>): Promise<number> {
  const started = performance.now();
  await run();
  return performance.now() - started;
}
