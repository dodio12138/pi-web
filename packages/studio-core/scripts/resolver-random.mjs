// Compares the resolver with an exhaustive search on many random catalogs.
// Usage: node --experimental-strip-types scripts/resolver-random.mjs [cases] [first seed]
import { SEED } from "../test/support/random.mjs";
import { checkScenario, newTally } from "../test/support/resolver-check.mjs";
import { inParallel, solver } from "../test/support/solver.mjs";

const cases = Number(process.argv[2] ?? 1500);
const first = Number(process.argv[3] ?? SEED);
if (![cases, first].every(Number.isSafeInteger)) throw new Error("Expected whole numbers");
const tally = newTally();
const failures = [];
const start = performance.now();
await inParallel(Array.from({ length: cases }, (_, index) => (first + index) >>> 0), async (seed) => {
  await checkScenario(solver, seed, tally).catch((error) => failures.push({ seed, error }));
});
console.log(`${cases} scenarios from seed ${first} in ${Math.round((performance.now() - start) / 1000)} s`);
console.log(JSON.stringify(tally, null, 1));
for (const { seed, error } of failures.slice(0, 5)) console.error(`seed ${seed}:`, error);
console.log(`${failures.length} failures`);
process.exitCode = failures.length > 0 ? 1 : 0;
