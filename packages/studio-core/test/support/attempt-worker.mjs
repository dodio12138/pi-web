// A process that does things with attempts, for startWorker() in databases.mjs.
// `stopAt` is the number of the step after which it reports the step's name and
// stands still, to be killed there. A step is a commit, a Git command that
// writes, or a change of a name on the disk. Step 0 is the moment before the
// first commit: before any other step the disk is as after the one before it.
import childProcess from "node:child_process";
import { once } from "node:events";
import { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { patchFs } from "./fs-faults.mjs";

const { stopAt = Infinity, work } = JSON.parse(process.argv[3]);
const report = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
let count = 0;
let isCounting = false;
function step(name) {
  if (!isCounting || count++ !== stopAt) return;
  report({ step: name });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const { exec } = DatabaseSync.prototype;
DatabaseSync.prototype.exec = function (sql) {
  if (sql !== "COMMIT") return exec.call(this, sql);
  if (count === 0) step("before commit");
  const result = exec.call(this, sql);
  step("after commit");
  return result;
};
const { execFile } = childProcess;
childProcess.execFile = (program, args, options, done) => {
  const command = program === "git" ? /\b(worktree (add|remove)|reset|branch|write-tree|commit-tree|update-ref)\b/.exec(args.join(" "))?.[0] : null;
  return execFile(program, args, options, (...result) => { if (command) step(`after git ${command}`); done(...result); });
};
syncBuiltinESMExports();
patchFs({ rename: async (real, ...args) => { await real(...args); step("after rename"); }, link: async (real, ...args) => { await real(...args); step("after link"); } });

const { openDiskStore } = await import("../../src/registry/index.ts");
const execution = { ...await import("../../src/execution/operations.ts"), ...await import("../../src/execution/index.ts") };
report("ready");
await once(process.stdin, "data");
process.stdin.pause();
isCounting = true;
const outcomes = [];
/** A list of `[function, options]`. */
for (const [name, options] of work) {
  outcomes.push(await execution[name]({ store: openDiskStore(options.studioRoot), by: "human", apply: true, ...options }).then((value) => JSON.parse(JSON.stringify(value ?? null)), (error) => ({ error: error.toPublic?.() ?? String(error.stack) })));
}
report({ outcomes, steps: count });
