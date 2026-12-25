// ST-302, C08: deleted is gone from Studio's files, and neither a kill nor an older database brings it back.
import assert from "node:assert/strict";
import { copyFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { reply, user } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { createId } from "../src/index.ts";
import { beginNewLog, deleteSession, listSessions, removeSession } from "../src/context/index.ts";
import { defineDatabase, migrateDatabase, openDatabase } from "../src/storage/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { studio } from "./support/cli.mjs";
import { LINES, contextSetting, head } from "./support/contexts.mjs";
import { notes, one, startWorker, temporaryDirectory } from "./support/databases.mjs";
import { stateOf } from "./support/drafts.mjs";
import { faults, systemError } from "./support/fs-faults.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { REGISTRY_WORKER, assertDamageIsFound, assertLinksAreRefused } from "./support/logs.mjs";

const LOG = ".studio/local/sessions";
const remove = ({ studioRoot }, sessionId) => removeSession({ studioRoot, sessionId, apply: true });
const erase = ({ studioRoot }, sessionId) => deleteSession({ studioRoot, sessionId, apply: true });
const listed = async ({ at, projects }, project) => (await listSessions({ ...at, projectId: project ? projects[project] : null })).map(({ sessionId, state }) => [sessionId, state]);

/** Files below `.studio/` that hold this text. */
function holding(studioRoot, text) {
  const root = join(studioRoot, ".studio");
  return readdirSync(root, { recursive: true }).filter((name) => statSync(join(root, name)).isFile() && readFileSync(join(root, name)).includes(text));
}
const marked = (mark, count = 150) => [head({ id: mark }), ...Array.from({ length: count }, (_, index) => (index % 2 ? reply : user)(`${mark}${index}`, index ? `${mark}${index - 1}` : null))];

test("ST-302: a deleted record is in no file below .studio, and the session file is as it was", async (t) => {
  const setting = await contextSetting(t);
  const { studioRoot, files, database, projects, file, assign, record, read } = setting;
  const [kept, gone] = [file(marked("KEPTMARK"), "kept.jsonl"), file(marked("GONEMARK"), "gone.jsonl")];
  const [a, b] = [(await assign(kept, "a")).sessionId, (await assign(gone, "a")).sessionId];
  for (const id of [a, b]) await record(id);
  // SQLite moves rows between pages while others come in between, which leaves pieces that `secure_delete` misses.
  for (let round = 1; round <= 4; round += 1) {
    file(marked("KEPTMARK", 150 + round * 90), "kept.jsonl");
    file(marked("GONEMARK", 150 + round * 70), "gone.jsonl");
    for (const id of [b, a]) await record(id);
  }
  const before = await read(a, "a");
  const outside = stateOf(files);
  const preview = await deleteSession({ studioRoot, sessionId: b });
  assert.deepEqual(preview, { status: "changed", isWritten: false, record: { projectId: projects.a, hostSessionId: "GONEMARK", events: 431, branches: 1, notes: 0, isInProject: true } });
  assert.deepEqual(await read(b, "a").then(({ events }) => events.length), 431);
  writeFileSync(join(studioRoot, ".studio/db/.context.sqlite.tmp-11111111-1111-4111-8111-111111111111"), "GONEMARK of a restoring that was killed");

  // Another process that has it open keeps the journal from going away by itself.
  const reader = new DatabaseSync(database);
  t.after(() => reader.close());
  reader.prepare("SELECT count(*) FROM sessions").get();
  assert.ok(holding(studioRoot, "GONEMARK").length > 0);
  assert.equal((await erase(setting, b)).isWritten, true);
  assert.deepEqual(holding(studioRoot, "GONEMARK"), []);
  assert.deepEqual(holding(studioRoot, "gone.jsonl"), [], "nor its path");
  assert.deepEqual(holding(studioRoot, b), [join("local/sessions", "00000002.json")], "only its ID stays, in the log");
  assert.deepEqual(stateOf(files), outside);
  assert.deepEqual(await read(a, "a"), before);
  await assertCodeAsync(read(b), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(await erase(setting, b), { status: "unchanged", isWritten: false, record: null });
  await assertCodeAsync(erase(setting, createId("session")), "NOT_FOUND_OR_DENIED");

  const again = await assign(gone, "a");
  assert.equal(again.status, "new");
  assert.notEqual(again.sessionId, b);
  assert.equal((await record(again.sessionId)).added, 431);
});

test("ST-302: removing rows alone leaves pieces of them in the file, and compacting does not", async (t) => {
  const definition = defineDatabase({ name: "pieces", applicationId: 0x53745402, authority: "rebuildable", migrations: [{ version: 1, name: "rows", sql: "CREATE TABLE pieces (id TEXT PRIMARY KEY, owner INTEGER NOT NULL, body TEXT NOT NULL) STRICT;" }] });
  const directory = temporaryDirectory(t);
  const { next, below } = seededRandom();
  let left = 0;
  // Whether it does depends on where the rows happen to lie.
  for (let round = 0; left === 0; round += 1) {
    assert.ok(round < 100, `no round left anything, seed ${SEED}`);
    const path = join(directory, `${round}.sqlite`);
    await migrateDatabase({ path, definition, create: true });
    const db = openDatabase({ path, definition });
    const count = () => readFileSync(path, "latin1").split("GONEMARK").length - 1;
    for (let part = 0; part < 20; part += 1) {
      db.transaction((handle) => { for (let row = below(150); row > 0; row -= 1) { const owner = below(3); handle.run("INSERT INTO pieces VALUES (?, ?, ?)", String(next()), owner, (owner === 1 ? "GONEMARK" : "KEPTMARK").repeat(below(row % 40 === 0 ? 1500 : 30))); } });
    }
    db.remove((handle) => handle.run("DELETE FROM pieces WHERE owner = 1"));
    db.close();
    left = count();
    const again = openDatabase({ path, definition });
    assert.equal(again.compact(), true);
    again.close();
    assert.equal(count(), 0);
  }
});

test("ST-302: a removal that forgets what points at its rows changes nothing", async (t) => {
  const path = join(temporaryDirectory(t), "notes.sqlite");
  const definition = notes(2);
  await migrateDatabase({ path, definition, create: true });
  const db = openDatabase({ path, definition });
  t.after(() => db.close());
  assert.throws(() => db.remove((handle) => handle.run("DELETE FROM notes")), { code: "INTEGRITY_FAILED" });
  assert.equal(one(db, "SELECT count(*) FROM notes"), 1);
  assert.throws(() => db.transaction((handle) => handle.run("INSERT INTO tags VALUES (99, 'x')")), { code: "INVALID_SCHEMA" }, "SQLite checks again afterwards");
  db.remove((handle) => { for (const table of ["tags", "notes"]) handle.run(`DELETE FROM ${table}`); });
  assert.equal(one(db, "SELECT count(*) FROM notes"), 0);
});

test("ST-302: while somebody reads the old state, deleting says that its bytes may be left, and does the rest later", async (t) => {
  const setting = await contextSetting(t);
  const { studioRoot, database, file, assign, record, read } = setting;
  const { sessionId } = await assign(file(marked("GONEMARK")), "a");
  await record(sessionId);
  const reader = new DatabaseSync(database);
  t.after(() => reader.close());
  reader.exec("BEGIN; SELECT count(*) FROM sessions");
  const error = await assertCodeAsync(erase(setting, sessionId), "UNKNOWN");
  assert.equal(error.retryable, true);
  await assertCodeAsync(read(sessionId), "NOT_FOUND_OR_DENIED");
  reader.exec("COMMIT");
  assert.equal((await erase(setting, sessionId)).status, "unchanged");
  assert.deepEqual(holding(studioRoot, "GONEMARK"), []);
});

test("ST-302: killed between the database and the log, nothing is readable, and the next command does the rest", async (t) => {
  const setting = await contextSetting(t);
  const { studioRoot, database, projects, file, assign, record, read } = setting;
  const path = file(marked("GONEMARK"));
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  const old = join(studioRoot, "old.sqlite");
  copyFileSync(database, old);
  const stop = async (options, ...args) => {
    const worker = startWorker(t, "run", { studioRoot, ...options, work: [["command", { args: ["session", ...args, "--studio", studioRoot, "--apply"] }]] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    assert.ok((await worker.next()).step);
    await worker.kill();
  };
  // Taken out: the database first. The log gets it from any later command.
  await stop({ stopAt: 0 }, "remove", sessionId);
  assert.equal(readdirSync(join(studioRoot, LOG)).filter((name) => !name.startsWith(".")).length, 1);
  assert.deepEqual(await listed(setting, "a"), []);
  assert.equal(readdirSync(join(studioRoot, LOG)).filter((name) => !name.startsWith(".")).length, 2);
  const putBack = () => { for (const suffix of ["-wal", "-shm"]) rmSync(`${database}${suffix}`, { force: true }); copyFileSync(old, database); };
  putBack();
  await assertCodeAsync(read(sessionId, "a"), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(await listed(setting), [[sessionId, "removed"]]);

  // Deleted: the log first. The bytes go with any later command.
  await stop({ stopAtCommit: true }, "delete", sessionId);
  assert.deepEqual(await listed(setting), []);
  assert.deepEqual(holding(studioRoot, "GONEMARK"), []);
  putBack();
  assert.deepEqual((await assign(path, "b", { apply: false })).closes, null, "a preview knows it, too");
  assert.deepEqual(holding(studioRoot, "GONEMARK"), []);
  assert.ok(projects.b);
});

test("ST-302: an older database that is put back by hand gives nobody what ended since", async (t) => {
  const setting = await contextSetting(t);
  const { studioRoot, database, file, assign, record, read } = setting;
  const paths = Object.fromEntries(["moved", "removed", "deleted", "kept", "again"].map((id) => [id, file([head({ id }), ...LINES.slice(1)], `${id}.jsonl`)]));
  const ids = {};
  for (const [name, path] of Object.entries(paths)) {
    ids[name] = (await assign(path, "a")).sessionId;
    await record(ids[name]);
  }
  const old = join(studioRoot, "old.sqlite");
  copyFileSync(database, old);
  const inB = (await assign(paths.moved, "b")).sessionId;
  await remove(setting, ids.removed);
  await erase(setting, ids.deleted);
  // In the project again, but not by the time that the old database knows.
  await remove(setting, ids.again);
  assert.equal((await assign(paths.again, "a")).sessionId, ids.again);
  const now = [[ids.kept, "current"], [ids.again, "current"]].sort();
  assert.deepEqual((await listed(setting, "a")).sort(), now);
  copyFileSync(old, database);
  for (const name of ["moved", "removed", "deleted", "again"]) await assertCodeAsync(read(ids[name], "a"), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(record(ids.deleted), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(read(inB, "b"), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(await listed(setting, "a"), [[ids.kept, "current"]]);
  // Resumed only by the person, and a deleted one not at all.
  assert.deepEqual(await assign(paths.removed, "a").then(({ status, sessionId }) => [status, sessionId]), ["resumed", ids.removed]);
  assert.equal((await assign(paths.deleted, "a")).status, "new");
  assert.equal((await read(ids.removed, "a")).events.length, 7);
});

test("ST-302: taken out and put in again within one tick of the clock counts as two times", async (t) => {
  const setting = await contextSetting(t);
  const { file, assign, read } = setting;
  const path = file();
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const { sessionId } = await assign(path, "a");
  for (let round = 0; round < 3; round += 1) {
    await remove(setting, sessionId);
    await assertCodeAsync(read(sessionId, "a"), "NOT_FOUND_OR_DENIED");
    assert.deepEqual(await assign(path, "a").then(({ status, sessionId: id }) => [status, id]), ["resumed", sessionId]);
    assert.equal((await read(sessionId, "a")).sessionId, sessionId);
  }
});

test("ST-302: a log that is damaged, lost or behind a link closes the sessions, and only a person begins a new one", { timeout: 60_000 }, async (t) => {
  const setting = await contextSetting(t);
  const { studioRoot, at, projects, file, assign, record, read } = setting;
  const path = file();
  const { sessionId } = await assign(path, "a");
  await remove(setting, sessionId);
  await assign(path, "a");
  const attempts = [
    () => read(sessionId, "a"), () => listSessions({ ...at, projectId: projects.a }), () => listSessions({ ...at, projectId: null }), () => record(sessionId), () => assign(path, "b"), () => remove(setting, sessionId), () => erase(setting, sessionId),
  ];
  await assertDamageIsFound(studioRoot, LOG, attempts);
  await assertLinksAreRefused(t, studioRoot, LOG, attempts.slice(0, 2));
  assert.deepEqual(await beginNewLog({ studioRoot, apply: true }), { status: "unchanged", isWritten: false });

  // Also when the database itself holds nothing that ended.
  const lost = join(studioRoot, "lost");
  const areClosed = async () => {
    renameSync(join(studioRoot, LOG), lost);
    for (const attempt of attempts) assert.match((await assertCodeAsync(attempt(), "INTEGRITY_FAILED")).message, /is missing[^]*new-log/);
  };
  await areClosed();
  renameSync(lost, join(studioRoot, LOG));
  await remove(setting, sessionId);
  await areClosed();
  assert.equal((await beginNewLog({ studioRoot })).isWritten, false);
  await assertCodeAsync(read(sessionId), "INTEGRITY_FAILED");
  assert.equal((await beginNewLog({ studioRoot, apply: true })).isWritten, true);
  assert.deepEqual(await listed(setting), [[sessionId, "removed"]]);
  assert.equal(readdirSync(join(studioRoot, LOG)).length, 2, "what the database says is taken out is in it");
});

test("ST-302: a change whose log entry fails says so, and doing it again completes it", async (t) => {
  const setting = await contextSetting(t);
  const { studioRoot, file, assign, read } = setting;
  const { sessionId } = await assign(file(), "a");
  const restore = faults(t, { link: async () => { throw systemError("ENOSPC"); } });
  const error = await assertCodeAsync(remove(setting, sessionId), "UNKNOWN");
  assert.equal(error.retryable, true);
  restore();
  assert.equal((await remove(setting, sessionId)).status, "unchanged");
  assert.equal(readdirSync(join(studioRoot, LOG)).length, 2);
  await assertCodeAsync(read(sessionId, "a"), "NOT_FOUND_OR_DENIED");
});

test("ST-302: the command line says what goes and what stays", async (t) => {
  const { studioRoot, projects, file, assign, record } = await contextSetting(t);
  const { sessionId } = await assign(file(), "a");
  await record(sessionId);
  const run = (code, ...args) => studio(["session", "delete", ...args, "--studio", studioRoot], code);
  assert.match(await run(0, sessionId), new RegExp(`^This would delete for good: 7 events and 2 branches of Pi session \\S+, recorded for ${projects.a}, which reads them now\\.\n.*session file is not touched[^]*Preview only`));
  assert.match(await run(0, sessionId, "--apply"), /^Deleted for good: 7 events[^]*Backups you made before still hold the record/);
  assert.equal(await run(0, sessionId, "--apply"), "It was deleted before. Nothing changed.\n");
  assert.equal(await run(3, createId("session"), "--apply"), "NOT_FOUND_OR_DENIED: Not found, or access is not allowed.\n");
  assert.match(await run(2, "ses_1"), /^Usage:/);
});
