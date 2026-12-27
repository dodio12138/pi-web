// Stands in for scripts/studio-run.mjs, with a host that asks no model. A file
// beside the Studio, for this attempt or for all that have none, says what its agent does, and at which step, by number or by name, this process is
// killed: a commit that writes, a change of a name on the disk, or what its agent
// does. Before any other step the disk is as after the one before it. Each step
// of the agent leaves a line in `log`.
import { appendFileSync, existsSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { patchFs } from "./fs-faults.mjs";

const options = JSON.parse(process.argv[2]);
const { steps, log, dieAt = Infinity, timing, isDeaf = false, isStubborn = false, child = null } = JSON.parse(readFileSync([options.attemptId, "default"].map((name) => join(dirname(options.studioRoot), `run-${name}.json`)).find(existsSync), "utf8"));
let count = 0;
function step(name) {
  if (typeof dieAt === "string" ? name !== dieAt : count++ !== dieAt) return;
  appendFileSync(log, `died ${name}\n`);
  process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
const { exec } = DatabaseSync.prototype;
let isWriting = false;
DatabaseSync.prototype.exec = function (sql) {
  if (sql.startsWith("BEGIN")) isWriting = sql === "BEGIN IMMEDIATE";
  const result = exec.call(this, sql);
  if (sql === "COMMIT" && isWriting) step("after a commit");
  return result;
};
patchFs({ rename: async (real, ...args) => { await real(...args); step("after rename"); }, link: async (real, ...args) => { await real(...args); step("after link"); } });

const { runAttempt } = await import("../../src/execution/index.ts");
const { openDiskStore } = await import("../../src/registry/index.ts");
const { fakeHost } = await import("./fake-host.mjs");
const say = (value) => { try { writeSync(3, `${JSON.stringify(value)}\n`); } catch { /* Nobody listens any more. */ } };
const ending = new AbortController();
process.on("SIGTERM", () => { if (!isDeaf) ending.abort(); });
const host = fakeHost(steps, { isStubborn, onStep(name, what) { appendFileSync(log, `${name}${name === "run" ? ` ${JSON.stringify(what)}` : name === "prompt" ? `, ${count} steps` : ""}\n`); step(name); } });
// Something that the run has started, in a group of its own, as Pi does with commands.
if (child) appendFileSync(log, `child ${spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", ...child }).pid}\n`);
step("start");
const { status, error } = await runAttempt({ ...options, store: openDiskStore(options.studioRoot), host, signal: ending.signal, timing: { look: 50, ...timing }, onBegun: (runId) => say({ runId }) }).catch((reason) => ({ status: "threw", error: String(reason) }));
say({ status, ...(error ? { error } : {}) });
appendFileSync(log, `over ${status}, ${count} steps\n`);
process.exit(0);
