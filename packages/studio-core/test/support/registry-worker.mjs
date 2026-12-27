// A process that makes drafts, changes sources, releases, lifecycles, project.yaml and the files of a project, searches, opens releases, and runs whole commands; see
// startWorker() in databases.mjs. `stopAt` is the number of the disk step before
// which it reports the step's name and stands still, to be killed there.
// `stopAtCommit` does so before the first commit to a database, or before that of this number.
import { existsSync, writeSync } from "node:fs";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { main } from "../../scripts/studio-cli.mjs";
import { StudioError } from "../../src/index.ts";
import { approveSource, changeLifecycle, createDraft, openDiskStore, openRelease, publishDraft, publishFiles, rebuildRegistryIndex, searchRegistry, withdrawSource } from "../../src/registry/index.ts";
import { unbindResource, withProjectLock } from "../../src/project/index.ts";
import { onDiskSteps } from "./disk-steps.mjs";
import { memoryStore } from "./memory-store.mjs";
import { change } from "./project-changes.mjs";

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
  let commits = 0;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "COMMIT" && ++commits === Number(stopAtCommit)) stop("commit");
    return exec.call(this, sql);
  };
}

const store = memoryStore();
const calls = {
  create: createDraft,
  unbind: unbindResource,
  approve: approveSource,
  withdraw: withdrawSource,
  lifecycle: changeLifecycle,
  publish: async (options) => {
    const { status, record } = await publishDraft({ ...options, store });
    return { status, record };
  },
  keep: (options) => publishFiles({ ...options, store: openDiskStore(studioRoot) }),
  rebuild: (options) => rebuildRegistryIndex({ ...options, store: openDiskStore(studioRoot) }),
  change: ({ studioRoot: root, ...options }) => change(root, options),
  /** Holds a project's lock until it is killed. */
  hold: ({ studioRoot: root }) => withProjectLock(root, async () => stop("held")),
  search: (options) => searchRegistry({ ...options, store: openDiskStore(studioRoot) }),
  /** One command of the command line. `studioRoot` is only where its disk steps are counted. */
  command: async ({ args }) => {
    let text = "";
    const add = (more) => { text += more; };
    return { code: await main(args, { out: add, err: add }), text };
  },
  /** Opens a release again and again, until three times began with the file `marker` there. Each time: whether it was there, and the outcome. */
  async openUntil({ marker, ...options }) {
    const attempts = [];
    while (attempts.filter(({ isLate }) => isLate).length < 3) {
      const isLate = existsSync(marker);
      const outcome = await openRelease({ ...options, store: openDiskStore(studioRoot) }).then(() => "opened", (error) => (error instanceof StudioError ? error.code : String(error?.stack)));
      if (attempts.push({ isLate, outcome }) === 1) report("begun");
    }
    return { status: "done", attempts };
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
