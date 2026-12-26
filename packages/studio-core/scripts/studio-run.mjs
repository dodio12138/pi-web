// The runner of one attempt, a process of its own (M4-ADR-0052). `studio task run`
// starts it; it is given {studioRoot, attemptId, fence, model} as JSON, and says
// on its descriptor 3 in one line that it has begun, or why not.
import { runAttempt } from "../src/execution/index.ts";
import { openDiskStore } from "../src/registry/index.ts";
import { toStudioError } from "../src/index.ts";
import { ending, say } from "./alone.mjs";

try {
  const options = JSON.parse(process.argv[2]);
  const { piRuns: host } = await import("../../studio-adapter-pi/src/runs.ts");
  const { status, error } = await runAttempt({ ...options, store: openDiskStore(options.studioRoot), host, signal: ending, onBegun: (runId) => say({ runId }) });
  say({ status, ...(error ? { error } : {}) });
} catch (error) {
  say({ error: toStudioError(error).toPublic() });
}
// Whatever Pi still has open ends with it.
process.exit(0);
