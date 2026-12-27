// ST-603, P01, O01: databases that earlier versions really wrote are upgraded as the doctor says, whatever interrupts that, and lose nothing.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { upgradeContext } from "../src/context/index.ts";
import { upgradeTasks } from "../src/execution/index.ts";
import { bytesOf } from "./support/attempts.mjs";
import { startWorker } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { brief, examine, follow } from "./support/doctors.mjs";
import { REGISTRY_WORKER, assertSurvivesInterruption } from "./support/logs.mjs";
import { STAGES, assertStillSo, done, oldStudio } from "./support/old-studios.mjs";

const LATEST = { context: 2, execution: 7 };
const WHAT = { context: "chats", execution: "tasks" };
const olderOf = ({ databases }) => Object.keys(databases).filter((name) => databases[name] < LATEST[name]);

for (const [stage, about] of Object.entries(STAGES).filter(([, of]) => olderOf(of).length > 0)) test(`ST-603, O01: the databases of ${stage} are upgraded as the doctor says, and all that it said then is still so`, { timeout: 120_000 }, async (t) => {
  withoutFlushes(t);
  const old = oldStudio(t, stage);
  const { place, studioRoot, projects, tasks } = old;
  const isDatabase = (name) => /\.sqlite/.test(name);
  const [name, ...others] = olderOf(about);
  assert.deepEqual(others, [], "one of them");
  const before = [bytesOf(place), bytesOf(place, isDatabase)];
  const { findings } = await examine(studioRoot, { verify: true });
  assert.deepEqual(brief({ findings }), [`database.older ${WHAT[name]}`]);
  assert.deepEqual(bytesOf(place), before[0], "looking at it changes nothing");
  await follow(findings[0]);
  assert.deepEqual(bytesOf(place, isDatabase), before[1], "nothing else is touched");
  assert.deepEqual(readdirSync(place).filter((file) => file.startsWith(`${name}-v${about.databases[name]}-`)).length, 2, "it is kept as it was, with its list");
  await assertStillSo(old);
  // An attempt that was at work is only known since there are runs with commands: the one before was not begun.
  assert.deepEqual(brief(await examine(studioRoot, { verify: true })), about.databases.execution >= 4 ? ["attempt.over Task broken (1)"] : []);
  if (stage === "st-401") assert.equal((await done(studioRoot, "task", "claim", "--project", projects.bone)).claim.task.taskId, tasks.ready, "and can be claimed, which could not be then");
});

for (const [stage, name, area] of [["st-302", "context", "session"], ["st-401", "execution", "task"]]) test(`ST-603, O01: the upgrade of the ${WHAT[name]} of ${stage}, killed at any step, has changed nothing or all, and is done again`, { timeout: 120_000 }, async (t) => {
  const database = `.studio/db/${name}.sqlite`;
  /** Where the page puts the copy of before. */
  const backups = (studioRoot) => join(studioRoot, "backups");
  const job = (studioRoot) => ["command", { args: [area, "upgrade", "--to", backups(studioRoot), "--studio", studioRoot, "--apply"] }];
  const said = {};
  const prepare = async () => {
    const old = oldStudio(t, stage);
    mkdirSync(backups(old.studioRoot));
    said[old.studioRoot] = old;
    return old.studioRoot;
  };
  const upgrade = name === "context" ? upgradeContext : upgradeTasks;
  await assertSurvivesInterruption(t, {
    prepare, job, codes: [], work: (studioRoot) => upgrade({ studioRoot, to: backups(studioRoot), apply: true }),
    read: (studioRoot) => { const db = new DatabaseSync(join(studioRoot, database)); try { return db.prepare("PRAGMA user_version").get().user_version; } finally { db.close(); } }, old: 1, next: LATEST[name],
    async verify(studioRoot, message) {
      const list = said[studioRoot].said.filter(({ args }) => args[0] === area && args[1] === "list");
      await assertStillSo({ studioRoot, said: list });
      assert.deepEqual(brief(await examine(studioRoot)), [], message);
      assert.ok(readdirSync(backups(studioRoot)).some((file) => /\.sqlite$/.test(file)), message);
    },
  });
  // And before each commit: it is all in one.
  for (let commit = 1, isStopped = true; isStopped; commit += 1) {
    const studioRoot = await prepare();
    const worker = startWorker(t, "run", { studioRoot, stopAtCommit: commit, work: [job(studioRoot)] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    isStopped = (await worker.next()).step === "commit";
    await worker.kill();
    assert.ok(isStopped || commit > 1);
    assert.deepEqual(brief(await examine(studioRoot)), commit === 1 ? [`database.older ${WHAT[name]}`] : []);
    assert.equal((await done(studioRoot, area, "upgrade", "--to", backups(studioRoot), "--apply")).upgrade.to, LATEST[name]);
    await assertStillSo(said[studioRoot]);
  }
});
