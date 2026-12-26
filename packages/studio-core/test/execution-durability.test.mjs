// ST-401, ST-402, T01, C08, O01: processes at once, kills, damage, deleting, and older databases.
import assert from "node:assert/strict";
import { copyFileSync, cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { StudioError } from "../src/index.ts";
import { EXECUTION_FILE, beginNewTaskLog, claimTask, createTask, deleteTask, executionDatabase, listTasks, upgradeTasks } from "../src/execution/index.ts";
import { defineDatabase, migrateDatabase } from "../src/storage/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { rawDatabase } from "./support/contexts.mjs";
import { startWorker } from "./support/databases.mjs";
import { REGISTRY_WORKER, assertDamageIsFound, assertSurvivesInterruption } from "./support/logs.mjs";
import { MARK, criterion, requires, task, taskSetting } from "./support/tasks.mjs";

const LOG = ".studio/local/tasks";
const worker = (t, studioRoot, options, ...commands) => startWorker(t, "run", { studioRoot, ...options, work: commands.map((args) => ["command", { args: ["task", ...args, "--studio", studioRoot, "--apply", "--json"] }]) }, REGISTRY_WORKER);
/** Two processes, each with its commands, released together. */
async function together(t, studioRoot, ...lists) {
  const workers = lists.map((commands) => worker(t, studioRoot, {}, ...commands));
  for (const process of workers) await process.next();
  for (const process of workers) process.go();
  return (await Promise.all(workers.map((process) => process.next()))).map((results) => results.map(({ code, text }) => ({ code, ...JSON.parse(text) })));
}

test("ST-401, T01: two processes that close a circle from both sides, or revise the same revision, do not both succeed", { timeout: 60_000 }, async (t) => {
  const { studioRoot, place, create, read, list } = await taskSetting(t);
  const file = (name, more) => { const path = join(place, `${name}.json`); writeFileSync(path, JSON.stringify(task(more))); return path; };
  const pairs = [];
  for (let index = 0; index < 12; index += 1) pairs.push([await create({ title: `a${index}` }), await create({ title: `b${index}` })]);
  const linking = await together(t, studioRoot, ...[0, 1].map((side) => pairs.map((pair, index) => ["revise", pair[side], "--revision", "1", "--from", file(`${side}-${index}`, { dependencies: requires(pair[1 - side]) })])));
  for (const index of pairs.keys()) assert.deepEqual(linking.map((results) => results[index].change.status).sort(), ["changed", "refused"], `pair ${index}`);
  assert.equal((await list()).length, 24, "and there is an order");

  const same = await together(t, studioRoot, ...[0, 1].map((side) => pairs.map(([id], index) => ["revise", id, "--revision", linking[0][index].code === 0 ? "2" : "1", "--from", file(`s${side}`, { title: `side ${side}` })])));
  for (const [index, [id]] of pairs.entries()) {
    const outcomes = same.map((results) => results[index]);
    assert.deepEqual(outcomes.map(({ code }) => code).sort(), [0, 1], `pair ${index}`);
    assert.equal(outcomes.find(({ code }) => code === 1).error.details.issues[0].rule, "task.changed");
    assert.equal((await read(id)).content.title, `side ${outcomes.findIndex(({ code }) => code === 0)}`);
  }
});

test("ST-401: killed right before a commit, nothing has happened, and the next command does it", { timeout: 60_000 }, async (t) => {
  const { studioRoot, projects, place, create, revise, release, read, list } = await taskSetting(t);
  const id = await create();
  const path = join(place, "task.json");
  writeFileSync(path, JSON.stringify(task({ title: "other", criteria: [criterion({ run: ["other"] })] })));
  const before = await read(id);
  for (const args of [["create", "--from", path, "--project", projects.a], ["revise", id, "--from", path, "--revision", "1"], ["ready", id, "--revision", "1"], ["cancel", id, "--revision", "1"]]) {
    const process = worker(t, studioRoot, { stopAtCommit: true }, args);
    await process.next();
    process.go();
    assert.deepEqual(await process.next(), { step: "commit" });
    assert.equal((await process.kill()).signal, "SIGKILL");
    assert.deepEqual([await read(id), (await list()).length], [before, 1], args[0]);
  }
  await release(id);
  assert.equal((await revise(id, 1, { title: "other" })).state, "ready");
});

test("ST-401: the first task and a deletion survive every failure and a kill at every step", { timeout: 120_000 }, async (t) => {
  const setting = await taskSetting(t, ["a"]);
  const { studioRoot, projects, place, create, read } = setting;
  let count = 0;
  const prepare = () => { const root = join(place, `copy-${count += 1}`); cpSync(studioRoot, root, { recursive: true }); return root; };
  const path = join(place, "task.json");
  writeFileSync(path, JSON.stringify(task()));
  const titles = (root) => listTasks({ studioRoot: root, projectId: null }).then((tasks) => (tasks.length > 0 ? "some" : "none"), ({ code }) => code);
  const first = await assertSurvivesInterruption(t, {
    prepare, read: titles, old: "none", next: "some", codes: ["EIO"],
    work: (root) => createTask({ studioRoot: root, projectId: projects.a, by: "human", task: task(), apply: true }), job: (root) => ["command", { args: ["task", "create", "--from", path, "--project", projects.a, "--studio", root, "--apply"] }],
  });
  assert.ok(first.some((step) => step.startsWith("link")));
  const id = await create();
  const other = await read(id);
  await assertSurvivesInterruption(t, {
    prepare, read: titles, old: "some", next: "none", codes: ["EIO"],
    work: (root) => deleteTask({ studioRoot: root, taskId: id, revision: 1, by: "human", apply: true }), job: (root) => ["command", { args: ["task", "delete", id, "--revision", "1", "--studio", root, "--apply"] }],
  });
  assert.deepEqual(await read(id), other);
});

test("ST-401, C08: a deleted task is in no file below .studio, and no older database brings it back", async (t) => {
  const { studioRoot, database, create, revise, erase, read, list, backup, restore } = await taskSetting(t);
  const holding = (text) => readdirSync(join(studioRoot, ".studio"), { recursive: true }).filter((name) => { const path = join(studioRoot, ".studio", name); return statSync(path).isFile() && readFileSync(path).includes(text); });
  const gone = await create({ title: "GONEMARK title", objective: "GONEMARK ".repeat(3000) });
  const kept = await create({ title: "kept", dependencies: requires(gone) });
  for (let revision = 1; revision < 6; revision += 1) await revise(gone, revision, { title: `GONEMARK ${revision}`, objective: "GONEMARK ".repeat(700 * revision) });
  const [old, copy] = [await backup(), join(studioRoot, "old.sqlite")];
  copyFileSync(database, copy);
  await assertCodeAsync(erase(gone, 5), "DIRTY_CONFLICT", "task.changed");
  assert.ok(holding("GONEMARK").length > 0);
  // Another process that has it open keeps the journal from going away by itself.
  const reader = new DatabaseSync(database);
  reader.prepare("SELECT count(*) FROM tasks").get();
  assert.deepEqual(await erase(gone, 6).then(({ status, task: { revisions } }) => [status, revisions]), ["changed", 6]);
  assert.deepEqual([holding("GONEMARK"), holding(gone).sort()], [[], ["db/execution.sqlite", join("local/tasks", "00000002.json")]], "its ID stays in the log, and with the task that names it");
  reader.close();
  for (const bring of [() => copyFileSync(copy, database), () => restore(old)]) {
    for (const suffix of ["-wal", "-shm"]) rmSync(`${database}${suffix}`, { force: true });
    await bring();
    await assertCodeAsync(read(gone), "NOT_FOUND_OR_DENIED");
    assert.deepEqual((await list()).map(({ taskId }) => taskId), [kept]);
    assert.deepEqual([(await read(kept)).waitsFor[0].reason, holding("GONEMARK")], ["deleted", []]);
  }
  assert.equal((await erase(gone, 6)).status, "unchanged");
});

test("ST-401, O01: restoring says what is lost, and an older version is upgraded only by the person", async (t) => {
  const { studioRoot, database, place, fresh, create, revise, cancel, erase, read, list, backup, restore } = await taskSetting(t);
  await assertCodeAsync(backup(), "SOURCE_UNAVAILABLE");
  const [same, changed, cancelled, gone] = [await create({ title: "same" }), await create({ title: "changed" }), await create({ title: "cancelled" }), await create({ title: "gone" })];
  const old = await backup();
  const before = await read(changed);
  await revise(changed, 1, { title: "now" });
  await cancel(cancelled);
  await erase(gone);
  const late = await create({ title: "late" });
  const now = await list();
  const expected = { isWritten: false, tasks: 3, deleted: [gone], missing: [late], older: [changed, cancelled], atWorkThen: [], atWorkNow: [], replaced: null };
  assert.deepEqual(await restore(old, { apply: false }), expected);
  assert.deepEqual(await list(), now);
  const replaced = fresh();
  assert.deepEqual(await restore(old, { replaced }), { ...expected, isWritten: true, replaced: "backup" });
  assert.deepEqual([await read(changed), (await read(cancelled)).state, (await list()).length], [before, "draft", 3]);
  await restore(replaced);
  assert.deepEqual(await list(), now);
  writeFileSync(database, "garbage ".repeat(2000));
  assert.deepEqual(await restore(old).then(({ missing, older, replaced: kind }) => [missing, older, kind]), [null, null, "damagedFiles"]);
  assert.equal((await read(same)).content.title, "same");

  const LATER = defineDatabase({ ...executionDatabase, migrations: [...executionDatabase.migrations, { version: 6, name: "later", sql: "ALTER TABLE tasks ADD COLUMN note TEXT NOT NULL DEFAULT 'new';" }] });
  const upgrade = (options) => upgradeTasks({ studioRoot, to: place, definition: LATER, ...options });
  assert.equal((await upgradeTasks({ studioRoot, to: place, apply: true })).status, "unchanged");
  assert.deepEqual(await upgrade(), { status: "changed", isWritten: false, from: 5, to: 6, backup: null });
  const done = await upgrade({ apply: true });
  assert.ok(done.isWritten && existsSync(done.backup));
  assert.match((await assertCodeAsync(list(), "UNSUPPORTED_VERSION")).message, /^\.studio\/db\/execution\.sqlite: .*newer build/);
  await restore(done.backup, { definition: LATER });
  const db = new DatabaseSync(database);
  assert.deepEqual(db.prepare("SELECT count(*) AS count, min(note) AS note FROM tasks").all().map((row) => ({ ...row })), [{ count: 3, note: "new" }]);
  db.close();
  // One that has no task yet is upgraded like any other.
  const empty = await taskSetting(t, ["a"]);
  await empty.erase(await empty.create());
  assert.deepEqual(await upgradeTasks({ studioRoot: empty.studioRoot, to: empty.place, definition: LATER, apply: true }).then(({ from, to, isWritten }) => [from, to, isWritten]), [5, 6, true]);
});

test("ST-402, O01: tasks of the version before are opened only after the person has upgraded them, and then can be claimed", async (t) => {
  const { studioRoot, projects, database, place, list, fresh, backup, restore, create, release } = await taskSetting(t);
  await create({ title: "one" });
  const now = await list();
  const old = join(place, "old.sqlite");
  const first = defineDatabase({ ...executionDatabase, migrations: executionDatabase.migrations.slice(0, 1) });
  await migrateDatabase({ path: old, definition: first, create: true });
  const db = new DatabaseSync(old);
  db.exec(`ATTACH '${database}' AS newer; INSERT INTO tasks SELECT * FROM newer.tasks; INSERT INTO task_revisions SELECT * FROM newer.task_revisions; INSERT INTO task_edges SELECT * FROM newer.task_edges;`);
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${database}${suffix}`, { force: true });
  copyFileSync(old, database);
  assert.match((await assertCodeAsync(list(), "UNSUPPORTED_VERSION")).message, /Upgrade it with: studio task upgrade$/);
  await assertCodeAsync(backup(), "UNSUPPORTED_VERSION");
  const { from, to, backup: saved } = await upgradeTasks({ studioRoot, to: place, apply: true });
  assert.deepEqual([from, to, await list()], [1, 5, now]);
  const [{ taskId }] = now;
  await release(taskId);
  await restore(saved, { replaced: fresh() });
  assert.deepEqual([await list(), (await claimTask({ studioRoot, projectId: projects.a, by: "human" })).why], [now, "nothingReady"], "also a backup from then");
});

test("ST-401: damage is named and never taken for nothing, and a lost log is not taken for one without deletions", async (t) => {
  const { studioRoot, projects, database, create, erase, read, list } = await taskSetting(t);
  const id = await create();
  await erase(await create({ title: "gone" }));
  const good = readFileSync(database);
  const sql = (statements) => { const db = new DatabaseSync(database); try { db.exec(statements); } finally { db.close(); } };
  const damages = {
    "not a database": [() => writeFileSync(database, "garbage ".repeat(2000)), "INTEGRITY_FAILED"], empty: [() => truncateSync(database, 0), "RECOVERY_REQUIRED"],
    newer: [() => sql("INSERT INTO studio_migrations VALUES (6, 'later', 'x', 'x'); PRAGMA user_version = 6"), "UNSUPPORTED_VERSION"],
    "text that is not JSON": [() => sql(`UPDATE task_revisions SET content = '{"${MARK}'`), "INTEGRITY_FAILED"], "a task that says nothing": [() => sql("PRAGMA foreign_keys = OFF; DELETE FROM task_revisions"), "INTEGRITY_FAILED"],
  };
  for (const [name, [damage, code]] of Object.entries(damages)) {
    damage();
    const bytes = rawDatabase(database);
    for (const attempt of [() => list(), () => read(id), () => create()]) {
      const error = await attempt().then(() => assert.fail(name), (reason) => reason);
      assert.ok(error instanceof StudioError && error.code === code && error.message.startsWith(`${EXECUTION_FILE}: `), `${name}: ${error.stack}`);
      assert.doesNotMatch(JSON.stringify(error), new RegExp(`${MARK}|studio-storage`));
    }
    assert.ok(rawDatabase(database).equals(bytes), name);
    for (const suffix of ["-wal", "-shm"]) rmSync(`${database}${suffix}`, { force: true });
    writeFileSync(database, good);
  }
  // SQLite itself keeps a task from depending on itself, and a state from being made up.
  for (const statement of ["UPDATE tasks SET state = 'blocked'", `INSERT INTO task_edges VALUES ('${id}', 1, 0, 'requires', '${id}', NULL)`, "UPDATE task_revisions SET author = 'agent'"]) assert.throws(() => sql(statement), /CHECK/);

  await assertDamageIsFound(studioRoot, LOG, [() => list(), () => create(), () => read(id), () => erase(id)]);
  rmSync(join(studioRoot, LOG), { recursive: true });
  assert.match((await assertCodeAsync(list(), "INTEGRITY_FAILED")).message, /studio task new-log$/);
  assert.deepEqual(await beginNewTaskLog({ studioRoot }), { status: "changed", isWritten: false });
  await assertCodeAsync(create(), "INTEGRITY_FAILED");
  assert.deepEqual(await beginNewTaskLog({ studioRoot, apply: true }), { status: "changed", isWritten: true });
  assert.deepEqual([(await list()).length, (await beginNewTaskLog({ studioRoot, apply: true })).status, Boolean(projects.a)], [1, "unchanged", true]);
});
