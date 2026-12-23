// Where the tests find the solver program. Without it they are skipped, and
// say so; STUDIO_REQUIRE_SOLVER=1 (scripts/test-solver.mjs) makes that a failure.
import { accessSync, constants } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { processSolver } from "../../src/resolver/index.ts";

const name = process.platform === "win32" ? "studio-solver.exe" : "studio-solver";
export const SOLVER_PATH = process.env.STUDIO_SOLVER_PATH ?? fileURLToPath(new URL(`../../../studio-solver/target/release/${name}`, import.meta.url));

function isBuilt() {
  try {
    accessSync(SOLVER_PATH, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
const available = isBuilt();
if (!available && process.env.STUDIO_REQUIRE_SOLVER === "1") throw new Error(`The solver is required but not built: ${SOLVER_PATH}`);

export const solver = processSolver({ command: SOLVER_PATH });

/** A test that needs the real program. */
export const solverTest = (title, options, run) => {
  const [settings, body] = run ? [options, run] : [{}, options];
  return test(title, { ...settings, ...(available ? {} : { skip: "studio-solver is not built; run `npm run test:solver` in packages/studio-core" }) }, body);
};

/** Runs `work` over the items, a few at a time: each one starts a process. */
export async function inParallel(items, work, width = 8) {
  const queue = items.entries();
  await Promise.all(Array.from({ length: width }, async () => {
    for (const [index, item] of queue) await work(item, index);
  }));
}
