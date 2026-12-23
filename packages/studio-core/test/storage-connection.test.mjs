// M0-DB01: what every connection guarantees before anything uses it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hasWalResetBug, migrateDatabase, nodeSqliteDriver, openDatabase, probeStorage } from "../src/storage/index.ts";
import { assertCode, assertCodeAsync } from "./helpers.mjs";
import { executionDatabase, notes, one, race, temporaryDirectory, wrappedDriver } from "./support/databases.mjs";

const v1 = notes(1);

test("M0-DB01: the runtime has what storage needs, and says which SQLite it is", (t) => {
  const runtime = probeStorage();
  t.diagnostic(`Node ${process.version}, SQLite ${runtime.sqliteVersion}, WAL reset bug: ${runtime.walResetBug}`);
  assert.match(runtime.sqliteVersion, /^3\.\d+\.\d+$/);
  assert.equal(runtime.walResetBug, hasWalResetBug(runtime.sqliteVersion));
  for (const affected of ["3.7.0", "3.44.5", "3.50.4", "3.50.6", "3.51.0", "3.51.2"]) assert.equal(hasWalResetBug(affected), true, affected);
  for (const fixed of ["3.44.6", "3.50.7", "3.51.3", "3.54.1", "4.0.0"]) assert.equal(hasWalResetBug(fixed), false, fixed);
});

test("M0-DB01: a runtime without SQLite, FTS5, or with an old SQLite fails with a stable error", () => {
  const without = (sqlPart, row) => ({
    open: (path, options) => {
      const real = nodeSqliteDriver.open(path, options);
      const fake = Object.create(real);
      fake.get = (sql, ...params) => (sql.includes(sqlPart) ? row : real.get(sql, ...params));
      return fake;
    },
  });
  assert.equal(assertCode(() => probeStorage(without("fts5", undefined)), "UNSUPPORTED_CAPABILITY").details.capability, "storage.fts5");
  assert.equal(assertCode(() => probeStorage(without("sqlite_version", { version: "3.40.0" })), "UNSUPPORTED_CAPABILITY").details.capability, "storage.sqliteVersion");
  // The real thing: Node can be started without SQLite.
  const source = fileURLToPath(new URL("../src/storage/index.ts", import.meta.url));
  const script = `const { probeStorage } = await import(${JSON.stringify(source)}); try { probeStorage(); } catch (error) { console.log(JSON.stringify(error)); }`;
  const output = execFileSync(process.execPath, ["--no-warnings", "--no-experimental-sqlite", "--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(JSON.parse(output).details.capability, "storage.sqlite");
});

test("M0-DB01: an authoritative database is refused where SQLite has the WAL reset bug; an index is not", async (t) => {
  const directory = temporaryDirectory(t);
  const withVersion = (version) => ({
    ...nodeSqliteDriver,
    open: (path, options) => {
      const real = nodeSqliteDriver.open(path, options);
      const fake = Object.create(real);
      fake.get = (sql, ...params) => (sql.includes("sqlite_version") ? { version } : real.get(sql, ...params));
      return fake;
    },
  });
  const [authoritative, rebuildable] = [v1, notes(1, { authority: "rebuildable" })];
  const path = join(directory, "existing.sqlite");
  await migrateDatabase({ path, definition: authoritative, create: true, driver: withVersion("3.51.3") });
  const before = readFileSync(path);
  for (const version of ["3.50.4", "3.51.2"]) {
    const driver = withVersion(version);
    const fresh = join(directory, `fresh-${version}.sqlite`);
    const refusals = [
      assertCode(() => openDatabase({ path, definition: authoritative, driver }), "UNSUPPORTED_CAPABILITY"),
      assertCode(() => openDatabase({ path, definition: authoritative, driver, readOnly: true }), "UNSUPPORTED_CAPABILITY"),
      await assertCodeAsync(migrateDatabase({ path, definition: notes(2), backupDirectory: directory, driver }), "UNSUPPORTED_CAPABILITY"),
      await assertCodeAsync(migrateDatabase({ path: fresh, definition: authoritative, create: true, driver }), "UNSUPPORTED_CAPABILITY"),
    ];
    assert.deepEqual(refusals.map((error) => error.details.capability), refusals.map(() => "sqlite.walReset"));
    assert.equal(existsSync(fresh), false, "nothing was created");
    assert.deepEqual(readFileSync(path), before);

    const index = join(directory, `index-${version}.sqlite`);
    await migrateDatabase({ path: index, definition: rebuildable, create: true, driver });
    const db = openDatabase({ path: index, definition: rebuildable, driver });
    assert.equal(one(db, "SELECT count(*) FROM notes"), 1);
    db.close();
  }
});

test("loading the protocol or storage does not load SQLite", () => {
  const load = (path) => `await import(${JSON.stringify(fileURLToPath(new URL(path, import.meta.url)))})`;
  const loaded = "console.log(process.moduleLoadList.some((name) => /sqlite/i.test(name)));";
  const script = `${load("../src/index.ts")}; const storage = ${load("../src/storage/index.ts")}; ${loaded} storage.probeStorage(); ${loaded}`;
  const output = execFileSync(process.execPath, ["--no-warnings", "--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(output, "false\ntrue\n");
});

test("M0-DB01: foreign keys hold on every connection; WAL and the busy timeout are really set", async (t) => {
  const path = join(temporaryDirectory(t), "notes.sqlite");
  const v2 = notes(2);
  await migrateDatabase({ path, definition: v2, create: true });
  for (let index = 0; index < 3; index += 1) {
    const db = openDatabase({ path, definition: v2, busyTimeoutMs: 1234 });
    assert.deepEqual(["foreign_keys", "journal_mode", "busy_timeout", "synchronous", "recursive_triggers", "secure_delete"].map((name) => one(db, `SELECT * FROM pragma_${name}`)), [1, "wal", 1234, 2, 1, 1]);
    assertCode(() => db.transaction((handle) => handle.run("INSERT INTO tags VALUES (999, 'orphan')")), "INVALID_SCHEMA", "storage.foreignKey");
    assert.equal(one(db, "SELECT count(*) FROM tags"), 1);
    db.close();
  }
});

test("M0-DB01: a connection that ignores a setting is refused", async (t) => {
  const path = join(temporaryDirectory(t), "notes.sqlite");
  await migrateDatabase({ path, definition: v1, create: true });
  const ignoring = (name) => ({
    ...nodeSqliteDriver,
    open: (file, options) => {
      const real = nodeSqliteDriver.open(file, options);
      if (name === "foreign_keys") real.exec("PRAGMA foreign_keys = OFF");
      if (name === "busy_timeout") real.exec("PRAGMA busy_timeout = 7");
      const connection = Object.create(real);
      connection.exec = (sql) => { if (!sql.includes(name)) real.exec(sql); };
      return connection;
    },
  });
  for (const [name, capability] of [["foreign_keys", "storage.foreignKeys"], ["busy_timeout", "storage.busyTimeout"], ["recursive_triggers", "storage.recursiveTriggers"], ["secure_delete", "storage.secureDelete"]]) {
    assert.equal(assertCode(() => openDatabase({ path, definition: v1, driver: ignoring(name) }), "UNSUPPORTED_CAPABILITY").details.capability, capability);
  }
});

test("M0-DB01: a file system that cannot do WAL is refused, not used in another mode", async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, "notes.sqlite");
  // SQLite's dot-file locking has no shared memory, so WAL is really refused, as on some network drives.
  const driver = wrappedDriver({ address: (file) => `file:${file}?vfs=unix-dotfile` });
  const error = await assertCodeAsync(migrateDatabase({ path, definition: v1, create: true, driver }), "UNSUPPORTED_CAPABILITY");
  assert.equal(error.details.capability, "storage.wal");
  assert.equal(existsSync(path) ? statSync(path).size : 0, 0, "nothing was created");
});

test("M0-DB01: opening never creates, and never touches a file that is not ours", async (t) => {
  const directory = temporaryDirectory(t);
  const missing = join(directory, "missing.sqlite");
  assertCode(() => openDatabase({ path: missing, definition: v1 }), "SOURCE_UNAVAILABLE");
  await assertCodeAsync(migrateDatabase({ path: missing, definition: v1 }), "SOURCE_UNAVAILABLE");
  assert.equal(existsSync(missing), false);

  const foreign = join(directory, "foreign.sqlite");
  const other = new DatabaseSync(foreign);
  other.exec("CREATE TABLE theirs (x); INSERT INTO theirs VALUES (1);");
  other.close();
  const text = join(directory, "text.sqlite");
  writeFileSync(text, "not a database\n".repeat(500));
  for (const [path, code, rule] of [[foreign, "INVALID_SCHEMA", "database.wrongApplication"], [text, "INTEGRITY_FAILED"]]) {
    const before = readFileSync(path);
    assertCode(() => openDatabase({ path, definition: v1 }), code, rule);
    await assertCodeAsync(migrateDatabase({ path, definition: v1, create: true }), code, rule);
    assert.deepEqual(readFileSync(path), before);
    assert.equal(existsSync(`${path}-wal`), false);
  }
});

test("M0-DB01: an emptied database is not taken for a new one", async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, "notes.sqlite");
  await migrateDatabase({ path, definition: v1, create: true });
  truncateSync(path, 0);
  assertCode(() => openDatabase({ path, definition: v1 }), "RECOVERY_REQUIRED");
  await assertCodeAsync(migrateDatabase({ path, definition: v1 }), "RECOVERY_REQUIRED");

  // Its WAL still holds commits, which SQLite would throw away with the first write.
  const lost = join(directory, "lost.sqlite");
  writeFileSync(`${lost}-wal`, "commits");
  for (const prepare of [() => {}, () => writeFileSync(lost, "")]) {
    prepare();
    assertCode(() => openDatabase({ path: lost, definition: v1 }), "INTEGRITY_FAILED");
    await assertCodeAsync(migrateDatabase({ path: lost, definition: v1, create: true }), "INTEGRITY_FAILED");
    assert.equal(readFileSync(`${lost}-wal`, "utf8"), "commits");
  }
});

test("database paths must be absolute file paths", async (t) => {
  const directory = temporaryDirectory(t);
  mkdirSync(join(directory, "folder"));
  for (const path of ["", ":memory:", "notes.sqlite", "file:/tmp/x?mode=memory", "/a\0b", undefined]) {
    assertCode(() => openDatabase({ path, definition: v1 }), "INVALID_SCHEMA", "path.notAbsolute");
  }
  assertCode(() => openDatabase({ path: join(directory, "folder"), definition: v1 }), "SOURCE_UNAVAILABLE");
  symlinkSync(join(directory, "nowhere"), join(directory, "dangling"));
  assertCode(() => openDatabase({ path: join(directory, "dangling"), definition: v1 }), "SOURCE_UNAVAILABLE");
  const odd = join(directory, "a?b#c%20 中文.sqlite");
  await migrateDatabase({ path: odd, definition: v1, create: true });
  assert.ok(existsSync(odd));
});

test("a read-only connection reads and cannot write", async (t) => {
  const path = join(temporaryDirectory(t), "notes.sqlite");
  await migrateDatabase({ path, definition: v1, create: true });
  const db = openDatabase({ path, definition: v1, readOnly: true });
  t.after(() => db.close());
  assert.equal(one(db, "SELECT count(*) FROM notes"), 1);
  assertCode(() => db.transaction((handle) => handle.run("DELETE FROM notes")), "SOURCE_UNAVAILABLE");
  assert.equal(statSync(path).mode & 0o777, 0o600, "private to its owner");
});

test("values SQLite would change silently are refused; the rest comes back as it went in", async (t) => {
  const path = join(temporaryDirectory(t), "notes.sqlite");
  await migrateDatabase({ path, definition: v1, create: true });
  const db = openDatabase({ path, definition: v1 });
  t.after(() => db.close());
  const write = (body) => () => db.transaction((handle) => handle.run("INSERT INTO notes (body) VALUES (?)", body));
  for (const text of ["a\0b", "\0", "x\ud800y"]) assertCode(write(text), "INVALID_SCHEMA", "storage.unstorableText");
  for (const number of [NaN, Infinity, 2 ** 53, 2n ** 60n]) assertCode(write(number), "INVALID_SCHEMA", "storage.unstorableNumber");
  for (const value of [undefined, true, {}, new Date()]) assertCode(write(value), "INVALID_SCHEMA", "storage.unstorableType");
  for (const text of ["", "中文 𠮷 👨‍👩‍👧", "'; DROP TABLE notes; --", "\ufeff\r\n"]) {
    write(text)();
    assert.equal(one(db, "SELECT body FROM notes ORDER BY note_id DESC LIMIT 1"), text);
  }
});

test("M0-DB01: one call runs one statement with all its values, or nothing", async (t) => {
  const path = join(temporaryDirectory(t), "notes.sqlite");
  await migrateDatabase({ path, definition: v1, create: true });
  const db = openDatabase({ path, definition: v1 });
  const raw = nodeSqliteDriver.open(path, { readOnly: false, busyTimeoutMs: 1000 });
  t.after(() => { db.close(); raw.close(); });
  const change = "UPDATE notes SET body = 'changed'";
  const calls = (sql, ...params) => ["run", "get", "all"].flatMap((method) => [() => raw[method](sql, ...params), () => db.transaction((handle) => handle[method](sql, ...params))]);
  for (const sql of [`${change} WHERE note_id = 1; ${change} WHERE note_id = 2`, `${change};;${change}`, `${change}; -- and\n SELECT 1`, `${change}; SELECT`, "", " ; ", "-- nothing"]) {
    for (const call of calls(sql)) assertCode(call, "INVALID_SCHEMA", "storage.notOneStatement");
  }
  for (const call of calls(`${change}\0; SELECT 1`)) assertCode(call, "INVALID_SCHEMA", "storage.sqlNul");
  // SQLite reads a value that is not given as NULL.
  for (const [sql, ...params] of [[`${change} WHERE note_id = ?`], [change, 1], ["UPDATE notes SET body = ? WHERE note_id = ?", "x"], [`${change} WHERE note_id = ?1`, 1], [`${change} WHERE note_id = :id`, 1]]) {
    for (const call of calls(sql, ...params)) assertCode(call, "INVALID_SCHEMA", "storage.parameterCount");
  }
  assert.equal(one(db, "SELECT body FROM notes"), "first");
  for (const sql of [`${change} || ';' ;`, `${change}; -- done; really`, `/* ; */ ${change} /* ? */ ; ;`, `${change} || '? ; ''?' WHERE "body" <> '?'`]) for (const call of calls(sql)) call();
  assert.equal(one(db, "SELECT body FROM notes"), "changed? ; '?");
});

test("M0-DB01: SQLite's messages, which hold names and values, stay private", async (t) => {
  const path = join(temporaryDirectory(t), "notes.sqlite");
  await migrateDatabase({ path, definition: v1, create: true });
  const db = openDatabase({ path, definition: v1 });
  t.after(() => db.close());
  const error = assertCode(() => db.transaction((handle) => handle.run("INSERT INTO notes (note_id, body) VALUES (1, 'secret')")), "INVALID_SCHEMA", "storage.primaryKey");
  assert.match(error.cause.message, /notes\.note_id/);
  assert.doesNotMatch(JSON.stringify(error), /notes|secret/);
});

test("M0-DB01: processes opening and closing the same file at once do not disturb each other", async (t) => {
  const { path, db } = await executionDatabase(t, temporaryDirectory(t));
  db.close(); // So that the WAL is removed and made again all the time.
  const results = await race(t, 4, "openAndClose", () => ({ path, rounds: 25 }));
  assert.deepEqual(results, results.map(() => ({})));
  const copy = `${path}.copy`;
  copyFileSync(path, copy);
  const check = new DatabaseSync(copy);
  assert.equal(check.prepare("SELECT count(*) AS n FROM outbox").get().n, 100);
  check.close();
});
