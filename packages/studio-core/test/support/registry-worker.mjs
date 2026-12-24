// A process that changes sources, releases and lifecycles; see startWorker() in
// databases.mjs. `stopAt` is the number of the disk step before which it reports
// the step's name and stands still, to be killed there.
import { writeSync } from "node:fs";
import { once } from "node:events";
import { StudioError } from "../../src/index.ts";
import { approveSource, changeLifecycle, publishDraft, withdrawSource } from "../../src/registry/index.ts";
import { onDiskSteps } from "./disk-steps.mjs";
import { memoryStore } from "./memory-store.mjs";

const { stopAt, studioRoot, work } = JSON.parse(process.argv[3]);
const report = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
if (stopAt !== undefined) {
  let count = 0;
  onDiskSteps(studioRoot, (name) => {
    if (count++ !== stopAt) return;
    report({ step: name });
    // Not a promise that never settles: the whole process must stop, as if frozen in this step.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  });
}

const store = memoryStore();
const calls = {
  approve: approveSource,
  withdraw: withdrawSource,
  lifecycle: changeLifecycle,
  publish: async (options) => {
    const { status, record } = await publishDraft({ ...options, store });
    return { status, record };
  },
};

report("ready");
await once(process.stdin, "data");
process.stdin.pause();
const outcomes = [];
/** `work` is a list of `[call, options]`. */
for (const [call, options] of work) {
  try {
    outcomes.push(await calls[call]({ studioRoot, ...options }));
  } catch (error) {
    outcomes.push({ status: error instanceof StudioError ? error.code : String(error?.stack) });
  }
}
report(outcomes);
