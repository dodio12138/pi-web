// The process that drives one workflow (M4-ADR-0066). `studio workflow start` and
// `continue` start it; it is given {studioRoot, workflowId} as JSON, and says on
// its descriptor 3 in one line that it drives it, or why not. It ends by itself
// as soon as all that is left waits for a person.
import { dirname, extname, join } from "node:path";
import { driveWorkflow, startRun } from "../src/execution/index.ts";
import { openDiskStore } from "../src/registry/index.ts";
import { toStudioError } from "../src/index.ts";
import { ending, say } from "./alone.mjs";

// Beside this one, also where a build has made one file of each (next.config.ts).
const RUNNER = join(dirname(process.argv[1]), `studio-run${extname(process.argv[1])}`);
try {
  const { studioRoot, workflowId } = JSON.parse(process.argv[2]);
  const store = openDiskStore(studioRoot);
  /** Loads all of Pi, so only when something is to be run. */
  const start = async (request) => startRun({ ...request, studioRoot, store, by: "human", host: (await import("../../studio-adapter-pi/src/runs.ts")).piRuns, runner: RUNNER });
  say(await driveWorkflow({ studioRoot, store, workflowId, start, signal: ending, onBegun: () => say({ status: "driving" }) }));
} catch (error) {
  say({ error: toStudioError(error).toPublic() });
}
process.exit(0);
