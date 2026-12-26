// The runner of one attempt, a process of its own (M4-ADR-0052). `studio task run`
// starts it; it is given {studioRoot, attemptId, fence, model} as JSON, and says
// on its descriptor 3 in one line that it has begun, or why not.
import { closeSync, writeSync } from "node:fs";
import { runAttempt } from "../src/execution/index.ts";
import { openDiskStore } from "../src/registry/index.ts";
import { toStudioError } from "../src/index.ts";

let isSaid = false;
/** Once: after that the number 3 may belong to another file. */
const say = (value) => {
  if (isSaid) return;
  isSaid = true;
  try {
    writeSync(3, `${JSON.stringify(value)}\n`);
  } catch {
    // Nobody listens any more.
  }
  closeSync(3);
};
const ending = new AbortController();
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => ending.abort());
for (const fault of ["uncaughtException", "unhandledRejection"]) process.on(fault, () => ending.abort("crashed"));
try {
  const options = JSON.parse(process.argv[2]);
  const { piRuns: host } = await import("../../studio-adapter-pi/src/runs.ts");
  const { status, error } = await runAttempt({ ...options, store: openDiskStore(options.studioRoot), host, signal: ending.signal, onBegun: (runId) => say({ runId }) });
  say({ status, ...(error ? { error } : {}) });
} catch (error) {
  say({ error: toStudioError(error).toPublic() });
}
// Whatever Pi still has open ends with it.
process.exit(0);
