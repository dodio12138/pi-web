// M0-DB02 and O01: migrations.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { defineDatabase, migrateDatabase, openDatabase, rebuildDatabase, restoreDatabase } from "../src/storage/index.ts";
import { assertCode, assertCodeAsync } from "./helpers.mjs";
import { notes, one, race, startWorker, temporaryDirectory, wrappedDriver } from "./support/databases.mjs";
import { keptContext } from "../src/context/database.ts";
import { keptExecution } from "../src/execution/database.ts";
import { digestOf } from "../src/protocol/sha256.ts";
import { registryIndex } from "../src/registry/registry-index.ts";
import { latestVersion, schemaOf } from "../src/storage/definition.ts";

async function atVersion(t, version, authority) {
  const directory = temporaryDirectory(t);
  const path = join(directory, "notes.sqlite");
  await migrateDatabase({ path, definition: notes(version, { authority }), create: true });
  return { directory, path, backupDirectory: join(directory, "backups") };
}

function edit(path, sql) {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
}

/** Everything a migration could have changed. */
function content(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  const tables = db.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all();
  const rows = tables.filter(({ sql }) => sql?.startsWith("CREATE TABLE")).map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);
  const result = JSON.stringify([db.prepare("PRAGMA user_version").get(), db.prepare("PRAGMA application_id").get(), tables, rows]);
  db.close();
  return result;
}

const extended = (sql, versions = 1) => notes(0, { migrations: [...notes(versions).migrations, { version: versions + 1, name: "extra", sql }] });

test("M0-DB02: migrations run once, in order, and keep the data", async (t) => {
  const { path, backupDirectory } = await atVersion(t, 1);
  assertCode(() => openDatabase({ path, definition: notes(3) }), "UNSUPPORTED_VERSION");
  const result = await migrateDatabase({ path, definition: notes(3), backupDirectory });
  assert.deepEqual([result.from, result.to, result.applied], [1, 3, [2, 3]]);
  assert.deepEqual(await migrateDatabase({ path, definition: notes(3) }), { from: 3, to: 3, applied: [] });
  const db = openDatabase({ path, definition: notes(3) });
  t.after(() => db.close());
  assert.deepEqual({ ...db.read((handle) => handle.get("SELECT body, tag, title FROM notes JOIN tags USING (note_id)")) }, { body: "first", tag: "old", title: "" });
  assert.deepEqual(db.read((handle) => handle.all("SELECT version, name FROM studio_migrations")).map((row) => ({ ...row })), notes(3).migrations.map(({ version, name }) => ({ version, name })));
});

test("M0-DB02: an authoritative database is not migrated without a verified backup", async (t) => {
  const { directory, path, backupDirectory } = await atVersion(t, 1);
  const before = content(path);
  await assertCodeAsync(migrateDatabase({ path, definition: notes(2) }), "INVALID_SCHEMA", "migration.backupRequired");
  assert.equal(content(path), before);
  // A backup that cannot be made, or comes out damaged, stops the migration.
  writeFileSync(join(directory, "file"), "");
  await assertCodeAsync(migrateDatabase({ path, definition: notes(2), backupDirectory: join(directory, "file") }), "SOURCE_UNAVAILABLE");
  const damaging = wrappedDriver({ backup: async () => {} });
  await assertCodeAsync(migrateDatabase({ path, definition: notes(2), backupDirectory, driver: damaging }), "INTEGRITY_FAILED");
  assert.equal(content(path), before);
  assert.deepEqual(readdirSync(backupDirectory), [], "no half-made backup is left");

  const { backup } = await migrateDatabase({ path, definition: notes(2), backupDirectory });
  const restored = join(directory, "restored.sqlite");
  assert.equal((await restoreDatabase({ backup: backup.path, definition: notes(2), target: restored })).databaseVersion, 1);
  assert.equal(content(restored), before);
});

test("M0-DB02: a rebuildable index migrates without a backup", async (t) => {
  const { path } = await atVersion(t, 1, "rebuildable");
  const result = await migrateDatabase({ path, definition: notes(2, { authority: "rebuildable" }) });
  assert.deepEqual([result.applied, result.backup], [[2], undefined]);
});

test("M0-DB02: a failed migration leaves nothing, whichever step fails and however", async (t) => {
  const failures = {
    "syntax error after a change": "CREATE TABLE extra (x); INSERT INTO notes (body) VALUES ('partial'); CREATE TABEL y (x);",
    "constraint": "UPDATE notes SET body = 'changed'; INSERT INTO notes (note_id, body) VALUES (1, 'again');",
    "orphan": "CREATE TABLE child (note_id INTEGER REFERENCES notes(note_id)); INSERT INTO child VALUES (42);",
    "rolls itself back": "UPDATE notes SET body = 'changed'; INSERT OR ROLLBACK INTO notes (note_id, body) VALUES (1, 'again');",
  };
  for (const [name, sql] of Object.entries(failures)) {
    const { path, backupDirectory } = await atVersion(t, 1);
    const before = content(path);
    // Version 2 succeeds, version 3 fails: neither may stay.
    const definition = notes(0, { migrations: [...notes(2).migrations, { version: 3, name: "bad", sql }] });
    const error = await assertCodeAsync(migrateDatabase({ path, definition, backupDirectory }), "INVALID_SCHEMA", "migration.failed");
    assert.equal(error.details.issues[0].pointer, "/migrations/2", name);
    assert.equal(content(path), before, name);
    openDatabase({ path, definition: notes(1) }).close();
  }
});

test("M0-DB02: a new database that fails to be created is not taken for a finished one", async (t) => {
  const path = join(temporaryDirectory(t), "notes.sqlite");
  const bad = notes(0, { migrations: [{ version: 1, name: "bad", sql: "CREATE TABLE a (x); SELECT nothing;" }] });
  await assertCodeAsync(migrateDatabase({ path, definition: bad, create: true }), "INVALID_SCHEMA", "migration.failed");
  assertCode(() => openDatabase({ path, definition: notes(1) }), "RECOVERY_REQUIRED");
  await migrateDatabase({ path, definition: notes(1), create: true });
  openDatabase({ path, definition: notes(1) }).close();
});

test("M0-DB02: a migration or rebuild that damages its own history is rolled back", async (t) => {
  const damages = {
    "deletes it": "DELETE FROM studio_migrations", "changes a checksum": "UPDATE studio_migrations SET checksum = 'x'", "drops it": "DROP TABLE studio_migrations",
    "renumbers it": "UPDATE studio_migrations SET version = version + 7", "adds to it": "INSERT INTO studio_migrations VALUES (8, 'x', 'x', 'x')",
    "replaces it": "ALTER TABLE studio_migrations RENAME TO old; CREATE VIEW studio_migrations AS SELECT * FROM old",
    "breaks it later": "CREATE TRIGGER t AFTER INSERT ON studio_migrations BEGIN DELETE FROM studio_migrations WHERE version = 1; END",
  };
  for (const [name, sql] of Object.entries(damages)) {
    for (const last of [true, false]) {
      const migrations = [...notes(1).migrations, { version: 2, name: "bad", sql }, ...(last ? [] : [{ version: 3, name: "good", sql: "CREATE TABLE good (x)" }])];
      const { path, backupDirectory } = await atVersion(t, 1);
      const before = content(path);
      await assertCodeAsync(migrateDatabase({ path, definition: notes(0, { migrations }), backupDirectory }), "INVALID_SCHEMA");
      assert.equal(content(path), before, name);
      openDatabase({ path, definition: notes(1) }).close();

      const index = await atVersion(t, 1, "rebuildable");
      const old = content(index.path);
      await assertCodeAsync(rebuildDatabase({ path: index.path, definition: notes(0, { authority: "rebuildable", migrations }), populate: () => {} }), "INVALID_SCHEMA");
      assert.equal(content(index.path), old, name);
    }
  }
  const { path, directory } = await atVersion(t, 1, "rebuildable");
  const before = content(path);
  const definition = notes(1, { authority: "rebuildable" });
  for (const [sql, rule] of [["DELETE FROM studio_migrations", "database.historyChanged"], ["COMMIT", "storage.statementNotAllowed"], ["PRAGMA user_version = 9", "storage.statementNotAllowed"]]) {
    await assertCodeAsync(rebuildDatabase({ path, definition, populate: (handle) => { handle.run(sql); } }), "INVALID_SCHEMA", rule);
    assert.equal(content(path), before);
  }
  assert.deepEqual(readdirSync(directory).filter((name) => /damaged/.test(name)), [], "the file itself was never at fault");
});

test("O02: a migration that runs out of space fails cleanly", async (t) => {
  const { path, backupDirectory } = await atVersion(t, 1);
  const before = content(path);
  const small = wrappedDriver({ opened: (connection) => connection.exec("PRAGMA max_page_count = 20") });
  const definition = extended("CREATE TABLE big AS WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) SELECT hex(randomblob(500)) AS x FROM n;");
  const error = await assertCodeAsync(migrateDatabase({ path, definition, backupDirectory, driver: small }), "SOURCE_UNAVAILABLE");
  assert.equal(error.details.reason, "storageFull");
  assert.equal(content(path), before);
});

test("M0-DB02: a parent table can be rebuilt without deleting its children", async (t) => {
  const { path, backupDirectory } = await atVersion(t, 2);
  const definition = extended("CREATE TABLE new_notes (note_id INTEGER PRIMARY KEY, body TEXT NOT NULL CHECK (body <> '')) STRICT; INSERT INTO new_notes SELECT note_id, body FROM notes; DROP TABLE notes; ALTER TABLE new_notes RENAME TO notes;", 2);
  await migrateDatabase({ path, definition, backupDirectory });
  const db = openDatabase({ path, definition });
  t.after(() => db.close());
  assert.equal(one(db, "SELECT count(*) FROM tags"), 1, "ON DELETE CASCADE did not fire");
  assertCode(() => db.transaction((handle) => handle.run("INSERT INTO tags VALUES (9, 'x')")), "INVALID_SCHEMA", "storage.foreignKey");
});

test("M0-DB02: a script cannot end or leave its transaction", () => {
  const define = (sql) => () => extended(sql);
  for (const sql of [
    "COMMIT", "CREATE TABLE a (x); COMMIT; BEGIN;", "/* ; */ END;", "-- CREATE\nROLLBACK", "SAVEPOINT s", "RELEASE s", "BEGIN",
    "PRAGMA foreign_keys = ON", "ATTACH 'x' AS y", "DETACH y", "VACUUM", "EXPLAIN SELECT 1", "ANALYZE",
    "CREATE TRIGGER t AFTER DELETE ON notes BEGIN SELECT 1; END; COMMIT;",
    "INSERT INTO notes (body) VALUES (';'';'); commit;", "SELECT ';\"' AS \"x;\"; End", "SELECT 1;;;\n\tcOmMiT",
  ]) assertCode(define(sql), "INVALID_SCHEMA", "migration.statementNotAllowed");
  for (const sql of ["", " ;; ", "-- only a comment", "/* open"]) assertCode(define(sql), "INVALID_SCHEMA", "migration.empty");
  assertCode(define("SELECT 1;\0 COMMIT"), "INVALID_SCHEMA", "migration.nul");
  for (const sql of [
    "CREATE TRIGGER t AFTER DELETE ON notes BEGIN SELECT CASE WHEN 1 THEN 2 END; DELETE FROM notes; END;",
    "create temp trigger t after delete on notes begin select 1; end; select 1",
    "INSERT INTO notes (body) VALUES ('COMMIT; -- /*');", "CREATE TABLE [a;COMMIT] (x)", "WITH a AS (SELECT 1) SELECT * FROM a -- done",
  ]) define(sql)();
});

test("M0-DB02: definitions are numbered 1, 2, 3 without gaps or repeats", () => {
  const [first, second, third] = notes(3).migrations;
  for (const migrations of [[second], [first, third], [first, first], [second, first], [{ ...first, version: 1.5 }]]) {
    assertCode(() => notes(0, { migrations }), "INVALID_SCHEMA", "migration.notConsecutive");
  }
  assertCode(() => notes(0), "INVALID_SCHEMA", "migration.none");
  for (const applicationId of [0, -1, 2 ** 31, 1.5]) assertCode(() => defineDatabase({ ...notes(1), applicationId }), "INVALID_SCHEMA", "database.applicationId");
  assertCode(() => defineDatabase({ ...notes(1), name: "../x" }), "INVALID_SCHEMA", "database.name");
});

test("M0-DB02: a changed, missing or invented past migration is refused, by every way in", async (t) => {
  const [first, second] = notes(2).migrations;
  const cases = [
    ["changed SQL", notes(0, { migrations: [{ ...first, sql: `${first.sql} ` }, second] }), null, "INTEGRITY_FAILED"],
    ["changed name", notes(0, { migrations: [first, { ...second, name: "renamed" }] }), null, "INTEGRITY_FAILED"],
    ["record edited", notes(2), "UPDATE studio_migrations SET checksum = 'x' WHERE version = 1", "INTEGRITY_FAILED"],
    ["first record gone", notes(2), "DELETE FROM studio_migrations WHERE version = 1", "INTEGRITY_FAILED"],
    ["last record gone", notes(2), "DELETE FROM studio_migrations WHERE version = 2", "INTEGRITY_FAILED"],
    ["all records gone", notes(2), "DELETE FROM studio_migrations", "INTEGRITY_FAILED"],
    ["no history table", notes(2), "DROP TABLE studio_migrations", "INTEGRITY_FAILED"],
    ["version number lowered", notes(2), "PRAGMA user_version = 1", "INTEGRITY_FAILED"],
    ["build knows less", notes(1), null, "UNSUPPORTED_VERSION"],
    ["future number only", notes(2), "PRAGMA user_version = 9", "UNSUPPORTED_VERSION"],
    ["future record only", notes(2), "INSERT INTO studio_migrations VALUES (3, 'x', 'x', 'x')", "UNSUPPORTED_VERSION"],
    ["another kind", defineDatabase({ ...notes(2), applicationId: 5 }), null, "INVALID_SCHEMA"],
  ];
  for (const [name, definition, sql, code] of cases) {
    const { path, backupDirectory } = await atVersion(t, 2);
    if (sql) edit(path, sql);
    const before = content(path);
    const error = assertCode(() => openDatabase({ path, definition }), code);
    if (code === "UNSUPPORTED_VERSION") assert.equal(error.details.direction, "newer", name);
    assertCode(() => openDatabase({ path, definition, readOnly: true }), code);
    await assertCodeAsync(migrateDatabase({ path, definition, backupDirectory, create: true }), code);
    assert.equal(content(path), before, name);
  }
});

test("M0-DB02: an old process stops as soon as a newer one has migrated", async (t) => {
  const { path, backupDirectory } = await atVersion(t, 1);
  const old = openDatabase({ path, definition: notes(1) });
  t.after(() => old.close());
  await migrateDatabase({ path, definition: notes(2), backupDirectory });
  assertCode(() => old.transaction((handle) => handle.run("DELETE FROM notes")), "UNSUPPORTED_VERSION");
  assertCode(() => one(old, "SELECT count(*) FROM notes"), "UNSUPPORTED_VERSION");
});

test("M0-DB02: processes that create or migrate at once: one does it, all succeed", async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, "notes.sqlite");
  const backupDirectory = join(directory, "backups");
  for (const [versions, create, expected] of [[2, true, [1, 2]], [3, false, [3]]]) {
    const results = await race(t, 5, "migrate", () => ({ path, versions, create, backupDirectory }));
    assert.deepEqual(results.filter(({ error }) => error), []);
    assert.deepEqual(results.flatMap(({ ok }) => ok.applied), expected);
  }
  assert.equal(readdirSync(backupDirectory).filter((name) => name.endsWith(".sqlite")).length, 1);
  const db = openDatabase({ path, definition: notes(3) });
  t.after(() => db.close());
  assert.equal(one(db, "SELECT count(*) FROM notes"), 1, "seeded once");
});

test("M0-DB02: two migrations in one process wait for each other", async (t) => {
  const { path, backupDirectory } = await atVersion(t, 1);
  const results = await Promise.all([1, 2, 3].map(() => migrateDatabase({ path, definition: notes(3), backupDirectory })));
  assert.deepEqual(results.map(({ applied }) => applied.length).sort(), [0, 0, 2]);
});

test("M0-DB02: a process killed before its migration commits leaves the old version", async (t) => {
  const { path, backupDirectory } = await atVersion(t, 1);
  const before = content(path);
  const worker = startWorker(t, "migrateAndHang", { path, versions: 3, backupDirectory });
  assert.equal(await worker.next(), "before commit");
  await assertCodeAsync(migrateDatabase({ path, definition: notes(3), backupDirectory, lockTimeoutMs: 50 }), "SOURCE_UNAVAILABLE");
  assert.equal((await worker.kill()).signal, "SIGKILL");
  assert.equal(content(path), before);
  assert.deepEqual((await migrateDatabase({ path, definition: notes(3), backupDirectory })).applied, [2, 3]);
});

const index = (versions) => notes(versions, { authority: "rebuildable" });
const populate = (body) => (handle) => { handle.run("DELETE FROM notes"); handle.run("INSERT INTO notes (body) VALUES (?)", body); };

test("O01: an index is rebuilt whatever is in it, and open readers see the change", async (t) => {
  const { path } = await atVersion(t, 2, "rebuildable");
  const open = openDatabase({ path, definition: index(2) });
  t.after(() => open.close());
  assert.deepEqual(await rebuildDatabase({ path, definition: index(2), populate: populate("again") }), { quarantined: null });
  assert.equal(one(open, "SELECT body FROM notes"), "again");
  for (const sql of ["PRAGMA user_version = 99", "DROP TABLE studio_migrations", "UPDATE studio_migrations SET checksum = 'x'", "CREATE VIEW v AS SELECT * FROM notes; CREATE VIRTUAL TABLE f USING fts5(x)"]) {
    edit(path, sql);
    assert.deepEqual(await rebuildDatabase({ path, definition: index(2), populate: populate(sql) }), { quarantined: null }, sql);
    assert.equal(one(open, "SELECT body FROM notes"), sql);
    assert.equal(one(open, "SELECT count(*) FROM sqlite_schema WHERE type = 'view' OR sql LIKE '%fts5%'"), 0);
  }
  const fresh = join(temporaryDirectory(t), "fresh.sqlite");
  await rebuildDatabase({ path: fresh, definition: index(1), populate: populate("new") });
  openDatabase({ path: fresh, definition: index(1) }).close();
});

test("O01: a failed rebuild keeps the old index", async (t) => {
  const { path } = await atVersion(t, 2, "rebuildable");
  const before = content(path);
  const failure = assertCode(() => openDatabase({ path: join(path, "x"), definition: index(2) }), "SOURCE_UNAVAILABLE");
  await assert.rejects(rebuildDatabase({ path, definition: index(2), populate: () => { throw failure; } }), (error) => error === failure);
  // Even a failure that looks like damage is the caller's own, so the file stays.
  const damage = await assertCodeAsync(restoreDatabase({ backup: path, definition: index(2), target: `${path}2` }), "SOURCE_INCOMPLETE");
  await assert.rejects(rebuildDatabase({ path, definition: index(2), populate: () => { throw damage; } }), (error) => error === damage);
  assert.equal(content(path), before);
  assert.deepEqual(readdirSync(join(path, "..")).filter((name) => name.includes("damaged")), []);
});

test("O01: a damaged index is moved aside and rebuilt, once, by any number of processes", async (t) => {
  const { path, directory } = await atVersion(t, 3, "rebuildable");
  writeFileSync(path, "garbage ".repeat(2000));
  const results = await race(t, 4, "rebuild", () => ({ path }));
  assert.deepEqual(results.filter(({ error }) => error), []);
  const aside = results.map(({ ok }) => ok.quarantined).filter(Boolean);
  assert.equal(aside.length, 1);
  assert.match(readFileSync(aside[0], "utf8"), /^garbage/);
  assert.equal(readdirSync(directory).filter((name) => name.includes("damaged")).length, 1);
  openDatabase({ path, definition: index(3) }).close();

  // A search table whose parts are gone can be neither read nor dropped.
  const broken = new DatabaseSync(path, { defensive: false });
  broken.exec("CREATE VIRTUAL TABLE f USING fts5(x); DROP TABLE f_config; DROP TABLE f_data;");
  broken.close();
  assert.ok((await rebuildDatabase({ path, definition: index(3), populate: populate("x") })).quarantined);
  openDatabase({ path, definition: index(3) }).close();

  // A WAL left without its database.
  const lost = join(directory, "lost.sqlite");
  writeFileSync(`${lost}-wal`, "commits");
  const { quarantined } = await rebuildDatabase({ path: lost, definition: index(1), populate: populate("x") });
  assert.ok(existsSync(`${quarantined}-wal`));
});

test("O01: an authoritative or foreign database is never rebuilt", async (t) => {
  const { path } = await atVersion(t, 1);
  const before = content(path);
  await assertCodeAsync(rebuildDatabase({ path, definition: notes(1), populate: () => {} }), "UNSUPPORTED_CAPABILITY");
  const other = defineDatabase({ ...index(1), applicationId: 5 });
  await assertCodeAsync(rebuildDatabase({ path, definition: other, populate: () => {} }), "INVALID_SCHEMA", "database.wrongApplication");
  assert.equal(content(path), before);
});

// A database is damaged when it is not made as its migrations make it now (M6-ADR-0081), so every Node, with its own SQLite, has to make the same.
test("whatever SQLite comes with Node, the migrations make the same tables", () => {
  const made = Object.entries({ execution: keptExecution.definition, context: keptContext.definition, index: registryIndex }).map(([name, definition]) => [name, latestVersion(definition), digestOf(Buffer.from(schemaOf(definition, latestVersion(definition)))).slice(0, 19)]);
  assert.deepEqual(made, [["execution", 7, "sha256:503831b7c838"], ["context", 2, "sha256:6023eb538d9f"], ["index", 1, "sha256:18e1831ecdb5"]]);
});
