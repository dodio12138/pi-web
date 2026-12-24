// Where the scripts and tests of this repository find the solver program. An
// installed Studio will get it from a package for its platform (M0-ADR-0014).
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** STUDIO_SOLVER_PATH, or else the one that was built here, whether or not it is there. */
export function solverPath() {
  const name = process.platform === "win32" ? "studio-solver.exe" : "studio-solver";
  return process.env.STUDIO_SOLVER_PATH ? resolve(process.env.STUDIO_SOLVER_PATH) : fileURLToPath(new URL(`../../studio-solver/target/release/${name}`, import.meta.url));
}
