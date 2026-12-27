// M6-ADR-0081: a backup lies where others can write, so nothing in it decides anything by itself. No code of its own comes back, no yes, nothing left to do; only the last one just as it was made is offered; and whose a library is, or which Studio this is, is never guessed from it.
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backupStudio, identityByBackup, lastBackup, restoreStudio } from "../src/backup/index.ts";
import { backupTasks, continueWorkflow, listApprovals, readWorkflow, reconcileAttempts, restoreTasks, startWorkflow } from "../src/execution/index.ts";
import { approveSource, grantRead, initStudio, openDiskStore, openRelease, readGrants, readSources, readStudio } from "../src/registry/index.ts";
import { entryName } from "../src/registry/numbered-log.ts";
import { digestOf } from "../src/protocol/sha256.ts";
import { blobDigest, canonicalBytes, createId } from "../src/index.ts";
import { fakeHost } from "./support/fake-host.mjs";
import { fullStudio, libraryIn, smallStudio } from "./support/backups.mjs";
import { printed, studio } from "./support/cli.mjs";
import { put } from "./support/attempts.mjs";
import { brief, examine, follow } from "./support/doctors.mjs";
import { remade, withTasks } from "./support/remade-backups.mjs";

const of = ({ findings }, rule) => findings.find((one) => one.rule === rule);
const DAMAGED = { code: "INTEGRITY_FAILED" };

test("a database with a trigger, a view, an index or a table that is not Studio's own is damaged, wherever it comes from", { timeout: 60_000 }, async (t) => {
  const { studioRoot, to, place } = await smallStudio(t);
  const { folder } = await backupStudio({ studioRoot, to });
  const file = join(place, "tasks.sqlite");
  await backupTasks({ studioRoot, to: file });
  const live = join(studioRoot, ".studio/db/execution.sqlite");
  const sound = readFileSync(file);
  const added = {
    trigger: "CREATE TRIGGER helper AFTER INSERT ON operations BEGIN UPDATE operations SET state = 'approved'; END", view: "CREATE VIEW helper AS SELECT 1", index: "CREATE INDEX helper ON tasks(state)", table: "CREATE TABLE helper (x)",
    "one trigger less": "DROP TRIGGER answer_stays", "another column": "ALTER TABLE tasks ADD COLUMN helper TEXT",
  };
  for (const [name, statement] of Object.entries(added)) {
    const path = join(place, `${name}.sqlite`);
    writeFileSync(path, sound);
    const db = new DatabaseSync(path);
    db.exec(statement);
    db.close();
    const bytes = readFileSync(path);
    writeFileSync(`${path}.manifest.json`, JSON.stringify({ ...JSON.parse(readFileSync(`${file}.manifest.json`)), sizeBytes: bytes.length, digest: blobDigest(bytes) }));
    await assert.rejects(restoreTasks({ studioRoot, backup: path, replaced: join(place, "replaced.sqlite") }), DAMAGED, name);
    if (name !== "trigger") continue;
    const forged = await withTasks(folder, join(place, "forged"), bytes);
    await assert.rejects(restoreStudio({ backup: forged, to: join(place, "whole") }), DAMAGED);
    const { losses } = await restoreStudio({ backup: forged, to: join(place, "rest"), isPartly: true });
    assert.deepEqual(losses.map(({ what }) => what), ["tasks"]);
    for (const suffix of ["-wal", "-shm"]) rmSync(`${live}${suffix}`, { force: true });
    writeFileSync(live, bytes);
    assert.deepEqual(brief(await examine(studioRoot)), ["database.damaged tasks"]);
    await assert.rejects(reconcileAttempts({ studioRoot, store: openDiskStore(studioRoot) }), DAMAGED);
  }
});

test("no yes of a restored database counts for what begins later, nothing is left to do, and its tasks can be started again", { timeout: 120_000 }, async (t) => {
  const s = await fullStudio(t);
  const { studioRoot, place, projects, sql, attempt, allowed, workflow, tasks, store } = s;
  // Allowed for all of the run, a permit for another attempt, and work trees that are to be taken away: the one of the running attempt, too.
  sql("INSERT INTO operations SELECT 'op_run', run_id, 'c', content, digest, rule, marks, asked_at, 'approved', 'run', NULL, asked_at, NULL, NULL, NULL, NULL, NULL, NULL FROM operations WHERE operation_id = ?", allowed);
  sql("INSERT INTO workflow_permits VALUES (?, ?, 'x', 'x')", workflow, tasks.ready);
  const [{ path }] = sql("SELECT path FROM workspaces WHERE attempt_id = ?", attempt.attemptId);
  put(path, { "work.txt": "work" });
  sql("INSERT INTO outbox (event_id, topic, attempt_id, created_at) VALUES (?, 'tree.discard', ?, 'x')", createId("event"), attempt.attemptId);
  await backupTasks({ studioRoot, to: join(place, "tasks.sqlite") });
  const { folder } = await backupStudio({ studioRoot, to: s.to });
  const whole = join(place, "restored");
  await restoreStudio({ backup: folder, to: whole });
  await restoreTasks({ studioRoot, backup: join(place, "tasks.sqlite"), replaced: join(place, "replaced.sqlite"), apply: true });
  for (const root of [whole, studioRoot]) {
    const db = new DatabaseSync(join(root, ".studio/db/execution.sqlite"));
    const rows = (query) => db.prepare(query).all().map((row) => ({ ...row }));
    assert.deepEqual(rows("SELECT operation_id FROM operations WHERE state IN ('waiting', 'approved') OR (answer = 'run' AND taken_back_at IS NULL)"), []);
    assert.deepEqual([rows("SELECT * FROM workflow_permits"), rows("SELECT * FROM outbox WHERE done_at IS NULL"), rows("SELECT * FROM workspaces WHERE state IN ('making', 'removing')")], [[], [], []]);
    db.close();
    assert.deepEqual(await listApprovals({ studioRoot: root, projectId: null }), []);
    assert.deepEqual((await reconcileAttempts({ studioRoot: root, store: openDiskStore(root), apply: true })).steps, []);
    const asked = { studioRoot: root, projectId: projects.a, workflowId: workflow };
    assert.equal((await readWorkflow(asked)).state, "cancelled");
    assert.equal((await continueWorkflow({ ...asked, by: "human", driver: "/none", apply: true })).status, "over");
    assert.ok(existsSync(join(path, "work.txt")));
  }
  const { status, tasks: [again] } = await startWorkflow({ studioRoot, store, projectId: projects.a, by: "human", host: fakeHost([]), model: "one", driver: "/none", tasks: [{ taskId: tasks.ready }] });
  assert.deepEqual([status, again.task.taskId], ["planned", tasks.ready]);
});

test("only the last backup as it was made is offered; any other one is shown by name and needs the word of a person", { timeout: 60_000 }, async (t) => {
  const s = await smallStudio(t);
  const { studioRoot, to, place, projects } = s;
  const secret = await (await libraryIn(t, studioRoot, projects.a)).publish("knowledge", { slug: "private" });
  const read = () => openRelease({ studioRoot, store: openDiskStore(studioRoot), projectId: projects.b, release: secret }).then(() => "readable", ({ code }) => code);
  const { folder } = await backupStudio({ studioRoot, to });
  assert.deepEqual((await examine(studioRoot)).findings, []);
  // Somebody else restores it, gives a right, and puts the backup of that in its place.
  const own = join(place, "own");
  await restoreStudio({ backup: folder, to: own });
  await grantRead({ studioRoot: own, readerId: projects.b, ownerId: projects.a });
  const forged = await backupStudio({ studioRoot: own, to });
  rmSync(folder, { recursive: true });
  renameSync(forged.folder, folder);
  const { findings } = await examine(studioRoot);
  assert.deepEqual(findings.map(({ rule, commands }) => [rule, commands]), [["backups.changed", []]]);
  await printed(["restore", folder, "--lost", "--studio", studioRoot, "--apply"], 1);
  const shown = await printed(["restore", folder, "--lost", "--studio", studioRoot]);
  assert.match(shown, new RegExp(`not the last backup[^]*${projects.b} may read all that is private to ${projects.a}\\n`));
  assert.deepEqual([await readGrants(studioRoot), await read()], [[], "NOT_FOUND_OR_DENIED"]);
  const [, digest] = /--digest (sha256:\S+)/.exec(shown);
  await printed(["restore", folder, "--lost", "--studio", studioRoot, "--digest", digest, "--apply"]);
  assert.equal(await read(), "readable", "when a person says so");
});

test("a record of a backup from before it had a seal is read, and is only worth a word when something is lost", async (t) => {
  const { studioRoot, to } = await smallStudio(t);
  await backupStudio({ studioRoot, to });
  const path = join(studioRoot, ".studio/local/backups", entryName(1));
  const { entryDigest, ...entry } = JSON.parse(readFileSync(path, "utf8"));
  delete entry.backup.seal;
  writeFileSync(path, canonicalBytes({ ...entry, entryDigest: digestOf(canonicalBytes(entry)) }));
  assert.equal(typeof entryDigest, "string");
  assert.equal((await lastBackup(studioRoot)).seal, undefined);
  assert.deepEqual((await examine(studioRoot)).findings, []);
  rmSync(join(studioRoot, ".studio/local/projects"), { recursive: true });
  const looked = await examine(studioRoot);
  assert.ok(of(looked, "backups.unknown"));
  assert.ok(!JSON.stringify(looked.findings.map(({ commands }) => commands)).includes("--lost"));
});

test("whose a library is, once nothing says it any more, is only filled in where all agree, and never shared by itself", { timeout: 60_000 }, async (t) => {
  for (const [isKnown, sourceProject] of [[true, "a"], [false, undefined]]) {
    const s = await smallStudio(t);
    const { studioRoot, projects } = s;
    rmSync(join(studioRoot, ".studio/local/sources"), { recursive: true });
    const library = await libraryIn(t, studioRoot, projects.a);
    const secret = await library.publish("knowledge", { slug: "private", ...(sourceProject ? { provenance: { sourceProjectId: projects.a } } : {}) });
    const read = () => openRelease({ studioRoot, store: openDiskStore(studioRoot), projectId: projects.b, release: secret }).then(() => "readable", ({ code }) => code);
    rmSync(join(studioRoot, ".studio/local/sources"), { recursive: true });
    const found = (await examine(studioRoot)).findings.find(({ rule, name }) => rule === "release.stranger" && name === "private 1.0.0");
    const { libraryId, sourceId } = library;
    await assert.rejects(approveSource({ studioRoot, libraryId, sourceId, allow: ["publish"] }), { code: "DIRTY_CONFLICT" });
    if (isKnown) await follow(found);
    else {
      assert.match(await printed(found.commands[0].slice(1), 2), /^Usage/);
      assert.deepEqual(await readSources(studioRoot), []);
      await follow(found, { "<--project and its ID, or --shared>": "--shared" });
    }
    assert.equal(await read(), isKnown ? "NOT_FOUND_OR_DENIED" : "readable");
  }
});

test("which Studio this is, the last backup says first, unless it was changed", async (t) => {
  const { studioRoot, to, place } = await smallStudio(t);
  const { studioId } = await readStudio(studioRoot);
  const { folder } = await backupStudio({ studioRoot, to });
  for (const name of ["a", "b"]) renameSync(join(place, name), join(place, `${name}-away`));
  rmSync(join(studioRoot, "studio.yaml"));
  await printed(["init", "--path", studioRoot, "--name", "Again"]);
  assert.equal((await readStudio(studioRoot)).studioId, studioId);
  rmSync(join(studioRoot, "studio.yaml"));
  await remade(folder, join(place, "changed"), (path, bytes) => path === "studio.yaml" ? `${bytes}# x\n` : bytes);
  rmSync(folder, { recursive: true });
  renameSync(join(place, "changed"), folder);
  assert.equal(await identityByBackup(studioRoot), null);
  await assert.rejects(initStudio({ path: studioRoot, name: "Again", identity: identityByBackup }), { code: "RECOVERY_REQUIRED" });
});

test("a file whose name begins like an option is one in the printed command, too", async (t) => {
  const { studioRoot, projects, place } = await smallStudio(t);
  put(join(place, "a"), { "--draft/index.md": "# Kept\n" });
  const words = ["resource", "keep", "--kind", "knowledge", "--description", "d", "--name", "Kept", "--project", projects.a, "--studio", studioRoot];
  const { digest } = await studio(["--json", ...words, "--", "--draft"]);
  await studio(["--json", ...words, "--digest", digest, "--apply", "--", "--draft"]);
  assert.deepEqual((await examine(studioRoot)).findings, []);
  rmSync(join(studioRoot, ".studio/store/blobs"), { recursive: true });
  const found = (await examine(studioRoot)).findings.find(({ commands: [command] }) => command?.[2] === "keep");
  assert.deepEqual(found.commands[0].slice(-2), ["--", "--draft"]);
  await follow(found);
  assert.ok(!(await examine(studioRoot)).findings.some(({ name }) => name === found.name));
});
