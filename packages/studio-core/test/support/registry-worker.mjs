// A process that changes sources, releases and lifecycles, and searches; see
// startWorker() in databases.mjs. `stopAt` is the number of the disk step before
// which it reports the step's name and stands still, to be killed there.
// `stopAtCommit` does so before the first commit to a database.
import { writeSync } from "node:fs";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { StudioError } from "../../src/index.ts";
import { approveSource, changeLifecycle, openDiskStore, publishDraft, rebuildRegistryIndex, searchRegistry, withdrawSource } from "../../src/registry/index.ts";
import { onDiskSteps } from "./disk-steps.mjs";
import { memoryStore } from "./memory-store.mjs";

const { stopAt, stopAtCommit, studioRoot, work } = JSON.parse(process.argv[3]);
const report = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
/** Not a promise that never settles: the whole process must stop, as if frozen in this step. */
function stop(step) {
  report({ step });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
if (stopAt !== undefined) {
  let count = 0;
  onDiskSteps(studioRoot, (name) => { if (count++ === stopAt) stop(name); });
}
if (stopAtCommit) {
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "COMMIT") stop("commit");
    return exec.call(this, sql);
  };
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
  rebuild: (options) => rebuildRegistryIndex({ ...options, store: openDiskStore(studioRoot) }),
  search: (options) => searchRegistry({ ...options, store: openDiskStore(studioRoot) }),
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
