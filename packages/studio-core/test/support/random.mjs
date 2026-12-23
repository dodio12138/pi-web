// Repeatable randomness. The seed is committed; STUDIO_TEST_SEED tries another
// one, and a failing test names the one it used.
import { fixtureJson } from "../helpers.mjs";

export const SEED = Number(process.env.STUDIO_TEST_SEED ?? fixtureJson("seed.json").seed) >>> 0;

/** mulberry32: small and the same everywhere. */
export function seededRandom(seed = SEED) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (limit) => Math.floor(next() * limit);
  return { next, below, pick: (items) => items[below(items.length)] };
}
