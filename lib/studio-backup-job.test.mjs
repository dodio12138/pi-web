// The one backup or restoring that goes on (M6-ADR-0077): kept here while the page comes and goes, one at a time, stopped by the person only, and in a process of its own.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { backupJob, dismissBackupJob, startBackupJob, stopBackupJob } = await jiti.import("./studio-backup-job.ts");
const { askStudioTasks, endStudioTasks, runStudioJob } = await jiti.import("./studio-tasks.ts");
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A run whose end the test decides. */
function held() {
  const run = (request, onProgress, signal) => new Promise((resolve, reject) => { Object.assign(run, { request, onProgress, signal, resolve: (answer) => resolve(JSON.stringify(answer)), reject }); });
  return run;
}
const refusal = (code, details) => Object.assign(new Error("No."), { toPublic: () => ({ code, message: "No.", details }) });

test("ST-601: one at a time, with how far it is, and its end stays until the person has seen it", async (t) => {
  t.mock.method(console, "error", () => {});
  assert.equal(backupJob(), null);
  const run = held();
  const { id } = startBackupJob({ job: "backup", studioRoot: "/s", to: "/stick" }, run);
  assert.deepEqual(backupJob(), { id, kind: "backup", folder: "/stick", state: "running", part: 0 });
  run.onProgress({ done: 5, total: 20 });
  assert.equal(backupJob().part, 0.25);
  assert.throws(() => startBackupJob({ job: "look", studioRoot: null, folder: "/stick" }, held()), (error) => error.status === 409 && error.details.reason === "busy");
  dismissBackupJob(id);
  assert.equal(backupJob().state, "running", "what goes on is not put away");
  run.resolve({ kind: "backup" });
  await tick();
  assert.deepEqual([backupJob().state, backupJob().part, backupJob().answer], ["done", 1, { kind: "backup" }]);
  dismissBackupJob("another");
  assert.equal(backupJob().id, id);
  dismissBackupJob(id);
  assert.equal(backupJob(), null);

  // An error is Studio's own, or says nothing of what was not foreseen.
  for (const [reason, code] of [[refusal("SOURCE_INCOMPLETE", { reason: "metadata" }), "SOURCE_INCOMPLETE"], [new Error("/private/path"), "UNKNOWN"]]) {
    const failing = held();
    startBackupJob({ job: "look", studioRoot: null, folder: "/stick" }, failing);
    failing.reject(reason);
    await tick();
    assert.deepEqual([backupJob().state, backupJob().error.code], ["failed", code]);
    assert.ok(!JSON.stringify(backupJob()).includes("private"));
  }
  // The next one takes its place.
  const last = held();
  const next = startBackupJob({ job: "look", studioRoot: null, folder: "/stick" }, last);
  stopBackupJob("another");
  assert.equal(last.signal.aborted, false);
  stopBackupJob(next.id);
  assert.deepEqual([last.signal.aborted, backupJob().state], [true, "stopping"]);
  assert.throws(() => startBackupJob({ job: "look", studioRoot: null, folder: "/stick" }, held()), "not before it has ended");
  last.reject(refusal("CANCELLED", { reason: "requested" }));
  await tick();
  assert.equal(backupJob(), null, "whoever stopped it knows");
  // It was faster than the person.
  const quick = held();
  stopBackupJob(startBackupJob({ job: "look", studioRoot: null, folder: "/stick" }, quick).id);
  quick.resolve({ kind: "look" });
  await tick();
  assert.equal(backupJob().state, "done");
  dismissBackupJob(backupJob().id);
});

test("ST-601: it has a process of its own, which outlives a change of the Studio, hears that it is to stop, and is gone afterwards", async (t) => {
  const place = mkdtempSync(join(tmpdir(), "studio-job-"));
  const [file, log] = [join(place, "child.mjs"), join(place, "pids")];
  writeFileSync(file, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(log)}, process.pid + "\\n");
process.on("disconnect", () => process.exit(0));
let asked;
process.on("message", (message) => {
  if ("cancel" in message) return process.send({ id: asked, code: 3, text: JSON.stringify({ code: "CANCELLED", message: "Stopped", details: { reason: "requested" } }) });
  asked = message.id;
  if (message.request.action) return process.send({ id: asked, code: 0, text: JSON.stringify("asked") });
  process.send({ progress: { done: 1, total: 2 } });
  if (message.request.to === "quick") process.send({ id: asked, code: 0, text: JSON.stringify("made") });
});`);
  const staying = setInterval(() => {}, 1000);
  const pids = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(Number) : []);
  const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const gone = async (pid) => { for (const end = Date.now() + 30_000; isAlive(pid);) { assert.ok(Date.now() < end); await new Promise((resolve) => setTimeout(resolve, 20)); } };
  t.after(() => { clearInterval(staying); endStudioTasks(); for (const pid of pids()) if (isAlive(pid)) process.kill(pid, "SIGKILL"); rmSync(place, { recursive: true, force: true }); });
  const seen = [];
  const stop = new AbortController();
  assert.equal(JSON.parse(await runStudioJob({ job: "backup", studioRoot: "/s", to: "quick" }, (progress) => seen.push(progress), stop.signal, file)), "made");
  assert.deepEqual(seen, [{ done: 1, total: 2 }]);
  await gone(pids()[0]);

  const slow = runStudioJob({ job: "backup", studioRoot: "/s", to: "slow" }, () => seen.push("slow"), stop.signal, file);
  const ended = slow.then(() => null, (error) => error);
  while (!seen.includes("slow")) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(JSON.parse(await askStudioTasks({ action: "list" }, file)), "asked");
  assert.equal(pids().length, 3, "the questions have another process");
  endStudioTasks();
  await gone(pids()[2]);
  assert.ok(isAlive(pids()[1]));
  stop.abort();
  assert.equal((await ended).code, "CANCELLED");
  await gone(pids()[1]);
});
