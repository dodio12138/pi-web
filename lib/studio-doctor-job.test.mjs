// The look at the whole Studio, for the page (M6-ADR-0080): what the settings know of damage comes from what is read anyway, the look is a job beside that of the backups, and a process that cannot be started has failed and does not go on for ever.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { backupJob, dismissBackupJob, startBackupJob } = await jiti.import("./studio-backup-job.ts");
const { dismissDoctorJob, doctorJob, startDoctorJob, stopDoctorJob } = await jiti.import("./studio-doctor-job.ts");
const { answerStudio, StudioRequestError } = await jiti.import("./studio-http.ts");
const { forgetDamage, isDamageKnown, noteDamage } = await jiti.import("./studio-trouble.ts");
const tick = () => new Promise((resolve) => setImmediate(resolve));
const answering = (answer) => async () => JSON.stringify(answer);
const LOOK = { job: "doctor", studioRoot: "/s", solverPath: "/x", verify: true, home: "/h" };
const none = { shown: [], count: 0 };

test("ST-602: something damaged is remembered of the Studio in which it was met, whichever way it came, and nothing else is", async () => {
  const ask = (work) => answerStudio(new Request("http://localhost/api/studio/x", { headers: { host: "localhost" } }), () => ({ studioRoot: "/s" }), work);
  const refuse = (code, details) => ask(async () => { throw new StudioRequestError(500, code, "No.", details); });
  for (const [code, details] of [["SOURCE_UNAVAILABLE", { reason: "busy" }], ["SOURCE_UNAVAILABLE", { reason: "storageFull" }], ["INTEGRITY_FAILED", { reason: "quoteHashMismatch" }], ["NOT_FOUND_OR_DENIED", {}]]) await refuse(code, details);
  await ask(async () => ({ body: { problems: [{ error: { code: "UNSUPPORTED_CAPABILITY", details: {} } }] } }));
  assert.equal(isDamageKnown("/s"), false);
  await refuse("INTEGRITY_FAILED", { reason: "corruptRecord" });
  assert.deepEqual([isDamageKnown("/s"), isDamageKnown("/other")], [true, false]);
  forgetDamage();
  // It is answered, and a part of it could not be read.
  await ask(async () => ({ body: { problems: [{ error: { code: "SOURCE_UNAVAILABLE", details: { reason: "missingBlob" } } }] } }));
  assert.equal(isDamageKnown("/s"), true);
  forgetDamage();
  startBackupJob({ job: "backup", studioRoot: "/s", to: "/stick" }, answering({ kind: "backup", isNoted: true, problems: { shown: [{ name: "x", why: "damaged" }], count: 1 }, leftOut: none }));
  await tick();
  assert.equal(isDamageKnown("/s"), true, "a backup reads all of it");
  dismissBackupJob(backupJob().id);
});

test("ST-602: a look that finds nothing broken ends the word about damage, one that does keeps it, and it goes on beside a backup", async (t) => {
  t.mock.method(console, "error", () => {});
  noteDamage("/s");
  startBackupJob({ job: "backup", studioRoot: "/s", to: "/stick" }, () => new Promise(() => {}));
  startDoctorJob(LOOK, answering({ findings: [{ rule: "index.damaged", severity: "look" }, { rule: "resource.damaged", severity: "broken" }], count: 2 }));
  assert.throws(() => startDoctorJob(LOOK, answering({})), (error) => error.status === 409);
  await tick();
  assert.deepEqual([doctorJob().state, doctorJob().answer.count, isDamageKnown("/s"), Object.keys(doctorJob()).sort()], ["done", 2, true, ["answer", "id", "part", "state"]], "and no path of its own");
  startDoctorJob(LOOK, answering({ findings: [], count: 0 }));
  await tick();
  assert.equal(isDamageKnown("/s"), false);
  let stopped = false;
  const { id } = startDoctorJob(LOOK, (_, __, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => { stopped = true; reject(new Error("stopped")); })));
  stopDoctorJob(id);
  await tick();
  assert.deepEqual([stopped, doctorJob()], [true, null]);

  // Too many files are open, say.
  startDoctorJob(LOOK, () => { throw new Error("/private: spawn EAGAIN"); });
  await tick();
  assert.deepEqual([doctorJob().state, doctorJob().error.code], ["failed", "UNKNOWN"]);
  assert.ok(!JSON.stringify(doctorJob()).includes("private"));
  dismissDoctorJob(doctorJob().id);
  assert.equal(doctorJob(), null);
});
