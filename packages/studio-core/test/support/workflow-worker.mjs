// Drives a workflow for startWorker() in databases.mjs, with run-worker.mjs as
// the runner. It is killed after its step `dieAt`: a commit that writes, a Git
// command that writes, a change of a name on the disk, or a runner that was
// started. Before any other step the disk is as after the one before it.
import childProcess from "node:child_process";
import { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { patchFs } from "./fs-faults.mjs";

const { studioRoot, workflowId, dieAt } = JSON.parse(process.argv[3]);
const report = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
let count = 0;
let isCounting = false;
function step(name) {
  if (!isCounting || count++ !== dieAt) return;
  report({ died: name });
  process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
const { exec } = DatabaseSync.prototype;
let isWriting = false;
DatabaseSync.prototype.exec = function (sql) {
  if (sql.startsWith("BEGIN")) isWriting = sql === "BEGIN IMMEDIATE";
  const result = exec.call(this, sql);
  if (sql === "COMMIT" && isWriting) step("commit");
  return result;
};
const { execFile } = childProcess;
childProcess.execFile = (program, args, options, done) => {
  const command = program === "git" ? /\b(worktree (add|remove)|reset|branch|write-tree|commit-tree|update-ref)\b/.exec(args.join(" "))?.[0] : null;
  return execFile(program, args, options, (...result) => { if (command) step(`git ${command}`); done(...result); });
};
syncBuiltinESMExports();
patchFs({ rename: async (real, ...args) => { await real(...args); step("rename"); }, link: async (real, ...args) => { await real(...args); step("link"); } });

const { openDiskStore } = await import("../../src/registry/index.ts");
const { driveWorkflow, startRun } = await import("../../src/execution/index.ts");
const { fakeHost } = await import("./fake-host.mjs");
const store = openDiskStore(studioRoot);
const runner = fileURLToPath(new URL("./run-worker.mjs", import.meta.url));
const ending = new AbortController();
process.on("SIGTERM", () => ending.abort());
isCounting = true;
const end = await driveWorkflow({
  studioRoot, store, workflowId, signal: ending.signal, onBegun: () => report({ begun: true }), timing: { look: 50, lookAround: 200, patience: 500 },
  start: async (request) => {
    const started = await startRun({ ...request, studioRoot, store, by: "human", host: fakeHost([]), runner });
    step("runner");
    return started;
  },
}).catch((error) => ({ error: String(error.stack) }));
report({ ...end, steps: count });
process.exit(0);
