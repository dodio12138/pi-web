// M0-DB01, T02: claims, fences, rollback and the outbox, with real processes.
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createId } from "../src/index.ts";
import { storageError } from "../src/storage/errors.ts";
import { migrateDatabase, nodeSqliteDriver, openDatabase } from "../src/storage/index.ts";
import { claimTask, consumeOnce, consumerProof, countEffect, dispatchOutbox, endAttempt, executionProof } from "../src/storage/proof/execution.ts";
import { assertCode } from "./helpers.mjs";
import { executionDatabase, one, race, startWorker, temporaryDirectory, wrappedDriver } from "./support/databases.mjs";

const count = (db, table, where = "1") => one(db, `SELECT count(*) FROM ${table} WHERE ${where}`);
const task = (db, taskId) => ({ ...db.read((handle) => handle.get("SELECT state, state_version AS stateVersion FROM tasks WHERE task_id = ?", taskId)) });
const everything = (db) => db.read((handle) => JSON.stringify(["tasks", "workspaces", "attempts", "outbox", "late_reports"].map((table) => handle.all(`SELECT * FROM ${table}`))));

async function consumerDatabase(t, directory) {
  const path = join(directory, "consumer.sqlite");
  await migrateDatabase({ path, definition: consumerProof, create: true });
  const db = openDatabase({ path, definition: consumerProof });
  t.after(() => db.close());
  return { path, db };
}

test("M0-DB01 T02: of many processes claiming the same tasks, one wins each", async (t) => {
  const { path, db, pairs } = await executionDatabase(t, temporaryDirectory(t), 20);
  const claims = pairs.map((pair) => ({ ...pair, stateVersion: 0 }));
  const results = await race(t, 6, "claim", () => ({ path, claims }));
  for (const [index, { taskId }] of pairs.entries()) {
    assert.deepEqual(results.map((result) => result[index].status).sort(), ["claimed", ...Array(5).fill("stale")]);
    assert.deepEqual(task(db, taskId), { state: "active", stateVersion: 1 });
  }
  assert.equal(count(db, "attempts"), 20);
  assert.equal(count(db, "outbox"), 20, "one event per claim that counted");
});

test("M0-DB01 T02: a workspace has one live writer, however many processes want it", async (t) => {
  const { path, db, pairs } = await executionDatabase(t, temporaryDirectory(t), 6);
  const [{ workspaceId }] = pairs;
  const results = await race(t, 6, "claim", (index) => ({ path, claims: [{ taskId: pairs[index].taskId, workspaceId, stateVersion: 0 }] }));
  assert.deepEqual(results.flat().map(({ status }) => status).sort(), ["claimed", ...Array(5).fill("workspaceBusy")]);
  assert.equal(count(db, "tasks", "state = 'ready' AND state_version = 0"), 5, "a loser's compare-and-swap is undone");
  assert.equal(one(db, "SELECT last_fence FROM workspaces WHERE workspace_id = ?", workspaceId), 1, "and so is its fence");
  assert.equal(count(db, "outbox"), 1);
});

test("M0-DB01: fences only grow, across processes and after attempts are removed", async (t) => {
  const { path, db, pairs: [pair] } = await executionDatabase(t, temporaryDirectory(t));
  const won = await race(t, 4, "cycle", () => ({ path, ...pair, rounds: 15 }));
  for (const fences of won) assert.deepEqual(fences, [...fences].sort((a, b) => a - b));
  assert.deepEqual(won.flat().sort((a, b) => a - b), Array.from({ length: 60 }, (_, index) => index + 1));
  const { stateVersion } = task(db, pair.taskId);
  assert.equal(stateVersion, 120);
  assert.equal(count(db, "outbox"), 120, "one event per change of state");
  db.transaction((handle) => handle.run("DELETE FROM attempts"));
  assert.equal(claimTask(db, { ...pair, stateVersion }).fence, 61);
});

test("T02: a late report is recorded and changes nothing", async (t) => {
  const { db, pairs: [pair] } = await executionDatabase(t, temporaryDirectory(t));
  const first = claimTask(db, { ...pair, stateVersion: 0 });
  assert.deepEqual(claimTask(db, { ...pair, stateVersion: 0 }), { status: "stale" });
  assert.equal(endAttempt(db, { ...first, status: "interrupted" }), "accepted");
  for (const stateVersion of [0, 1, 3]) assert.deepEqual(claimTask(db, { ...pair, stateVersion }), { status: "stale" }, "ready again, but not as it was read");
  const second = claimTask(db, { ...pair, stateVersion: 2 });
  assert.deepEqual([first.fence, second.fence], [1, 2]);
  const outbox = count(db, "outbox");
  for (const report of [first, { ...second, fence: first.fence }, { ...first, fence: second.fence }, { attemptId: createId("attempt"), fence: 2 }]) {
    assert.equal(endAttempt(db, { ...report, status: "completed" }), "late");
  }
  assert.deepEqual(task(db, pair.taskId), { state: "active", stateVersion: 3 });
  assert.deepEqual([count(db, "outbox"), count(db, "late_reports")], [outbox, 4]);
  assert.equal(endAttempt(db, { ...second, status: "completed" }), "accepted");
  assert.equal(endAttempt(db, { ...second, status: "completed" }), "late", "a repeated report too");
  assert.deepEqual(task(db, pair.taskId), { state: "review", stateVersion: 4 });
});

test("M0-DB01: a claim that fails at any statement leaves nothing", async (t) => {
  const { path, db, pairs: [pair], projectId } = await executionDatabase(t, temporaryDirectory(t));
  const before = everything(db);
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  let failed = 0;
  for (const event of ["UPDATE ON tasks", "UPDATE ON workspaces", "INSERT ON attempts", "INSERT ON outbox"]) {
    for (const how of ["ABORT", "ROLLBACK", "FAIL"]) {
      raw.exec(`CREATE TRIGGER fault AFTER ${event} BEGIN SELECT RAISE(${how}, 'fault'); END`);
      assertCode(() => claimTask(db, { ...pair, stateVersion: 0 }), "INVALID_SCHEMA", "storage.trigger");
      raw.exec("DROP TRIGGER fault");
      assert.equal(everything(db), before, `${event} ${how}`);
      failed += 1;
    }
  }
  assert.equal(failed, 12);
  // Another project's workspace, and one that does not exist.
  const other = createId("workspace");
  db.transaction((handle) => {
    handle.run("INSERT INTO projects VALUES (?)", createId("project"));
    handle.run("INSERT INTO workspaces (workspace_id, project_id) SELECT ?, project_id FROM projects WHERE project_id <> ?", other, projectId);
  });
  const withOther = everything(db);
  assertCode(() => claimTask(db, { ...pair, workspaceId: other, stateVersion: 0 }), "INVALID_SCHEMA", "storage.foreignKey");
  assertCode(() => claimTask(db, { ...pair, workspaceId: createId("workspace"), stateVersion: 0 }), "NOT_FOUND_OR_DENIED");
  assert.equal(everything(db), withOther);
  assert.equal(claimTask(db, { ...pair, stateVersion: 0 }).status, "claimed");
});

test("M0-DB01: a transaction is synchronous, does not nest and leaves no usable handle", async (t) => {
  const { db, projectId } = await executionDatabase(t, temporaryDirectory(t));
  const before = everything(db);
  const add = (handle) => handle.run("INSERT INTO workspaces (workspace_id, project_id) VALUES (?, ?)", createId("workspace"), projectId);
  let kept;
  let late;
  assert.throws(() => db.transaction(async (handle) => {
    add(handle);
    await null;
    try { add(handle); } catch (error) { late = error; throw error; }
  }), TypeError);
  assert.throws(() => db.transaction((handle) => { add(handle); db.transaction(add); }), TypeError);
  assert.throws(() => db.transaction((handle) => { kept = handle; add(handle); throw new RangeError("mine"); }), RangeError);
  assert.throws(() => add(kept), TypeError);
  // SQLite ends the transaction by itself here; work that carries on must not commit row by row.
  assert.throws(() => db.transaction((handle) => {
    add(handle);
    try { handle.run("INSERT OR ROLLBACK INTO projects VALUES (?)", projectId); } catch { /* ignored on purpose */ }
    add(handle);
  }), TypeError);
  assert.throws(() => db.transaction((handle) => {
    add(handle);
    try { handle.run("INSERT OR ROLLBACK INTO projects VALUES (?)", projectId); } catch { /* ignored on purpose */ }
  }), TypeError, "nor may it be reported as committed");
  await new Promise(setImmediate);
  assert.ok(late instanceof TypeError);
  assert.equal(everything(db), before);
});

const NOT_FOR_HANDLES = [
  "COMMIT", "END", "ROLLBACK", "BEGIN", "SAVEPOINT s", "RELEASE s", "/* x */ commit", "-- x\nCOMMIT;", ";COMMIT",
  "PRAGMA user_version = 9", "PRAGMA foreign_keys = OFF", "PRAGMA query_only = OFF", "PRAGMA user_version", "EXPLAIN PRAGMA user_version = 9",
  "ATTACH ':memory:' AS other", "DETACH other", "VACUUM", "ANALYZE", "REINDEX", "DROP TABLE outbox", "CREATE TABLE extra (x)", "CREATE TEMP TABLE extra (x)", "ALTER TABLE outbox ADD COLUMN x",
];

test("M0-DB01: no handle can end its transaction, change a setting or change the schema", async (t) => {
  const { path, db, pairs: [pair] } = await executionDatabase(t, temporaryDirectory(t));
  const before = everything(db);
  for (const sql of NOT_FOR_HANDLES) {
    for (const method of ["run", "get", "all"]) {
      assertCode(() => db.transaction((handle) => { handle.run("UPDATE tasks SET state_version = 7"); handle[method](sql); }), "INVALID_SCHEMA", "storage.statementNotAllowed");
      // Even a caller that ignores the refusal is still in its transaction.
      assert.throws(() => db.transaction((handle) => {
        handle.run("UPDATE tasks SET state_version = 7");
        try { handle[method](sql); } catch { /* ignored on purpose */ }
        throw new RangeError("mine");
      }), RangeError);
      if (method !== "run") assertCode(() => db.read((handle) => handle[method](sql)), "INVALID_SCHEMA", "storage.statementNotAllowed");
    }
    assert.equal(everything(db), before, sql);
  }
  openDatabase({ path, definition: executionProof }).close();
  assert.equal(claimTask(db, { ...pair, stateVersion: 0 }).status, "claimed");
});

test("M0-DB01: SQLite itself refuses to write during a read, and writes again after it", async (t) => {
  const { path, db } = await executionDatabase(t, temporaryDirectory(t));
  const before = everything(db);
  const seen = [];
  const watched = openDatabase({ path, definition: executionProof, driver: wrappedDriver({ exec: (sql) => { seen.push(sql); } }) });
  t.after(() => watched.close());
  for (const sql of ["UPDATE tasks SET state_version = 7 RETURNING 1", "DELETE FROM tasks", "INSERT INTO projects VALUES ('x')"]) {
    assertCode(() => watched.read((handle) => handle.all(sql)), "INVALID_SCHEMA", "storage.statementNotAllowed");
  }
  // This begins like a query, so only SQLite can tell.
  seen.length = 0;
  let inside;
  assertCode(() => watched.read((handle) => {
    inside = handle.get("SELECT * FROM pragma_query_only").query_only;
    return handle.all("WITH one AS (SELECT 'x' AS id) INSERT INTO projects SELECT id FROM one RETURNING 1");
  }), "SOURCE_UNAVAILABLE");
  assert.equal(inside, 1);
  assert.deepEqual(seen, ["PRAGMA query_only = ON", "BEGIN", "ROLLBACK", "PRAGMA query_only = OFF"]);
  assert.throws(() => watched.read(() => { throw new RangeError("mine"); }), RangeError);
  assert.throws(() => watched.read(() => watched.read(() => 1)), TypeError);
  assert.equal(everything(db), before);
  watched.transaction((handle) => handle.run("INSERT INTO projects VALUES ('after')"));
  assert.equal(count(db, "projects"), 2);
});

test("M0-DB01: a connection that cannot leave or enter read-only mode is not used", async (t) => {
  const { path } = await executionDatabase(t, temporaryDirectory(t));
  for (const [ignored, ranWork] of [["ON", false], ["OFF", true]]) {
    let closed = false;
    const db = openDatabase({ path, definition: executionProof, driver: {
      open: (file, options) => {
        const real = nodeSqliteDriver.open(file, options);
        const connection = Object.create(real);
        connection.exec = (sql) => { if (sql !== `PRAGMA query_only = ${ignored}`) real.exec(sql); };
        connection.close = () => { closed = true; real.close(); };
        return connection;
      },
    } });
    let ran = false;
    assert.equal(assertCode(() => db.read(() => { ran = true; }), "UNSUPPORTED_CAPABILITY").details.capability, "storage.queryOnly");
    assert.equal(ran, ranWork);
    assert.equal(closed, ignored === "OFF", "one that stays read-only is closed");
    db.close();
  }
});

test("M0-DB01: no transaction can leave a database that its own build refuses", async (t) => {
  const { path, db } = await executionDatabase(t, temporaryDirectory(t));
  const before = everything(db);
  for (const sql of ["DELETE FROM studio_migrations", "UPDATE studio_migrations SET checksum = 'x'", "INSERT INTO studio_migrations VALUES (2, 'x', 'x', 'x')", "UPDATE studio_migrations SET version = 2"]) {
    assertCode(() => db.transaction((handle) => { handle.run("UPDATE tasks SET state_version = 7"); handle.run(sql); }), "INVALID_SCHEMA", "database.historyChanged");
    assert.equal(everything(db), before, sql);
    openDatabase({ path, definition: executionProof }).close();
  }
});

test("M0-DB01: a commit that fails is either undone or unknown, never reported as done", async (t) => {
  const { path } = await executionDatabase(t, temporaryDirectory(t));
  for (const [errcode, code] of [[5, "SOURCE_UNAVAILABLE"], [787, "INVALID_SCHEMA"], [10, "UNKNOWN"], [1034, "UNKNOWN"], [13, "UNKNOWN"]]) {
    const failure = storageError(Object.assign(new Error("private"), { errcode }));
    const db = openDatabase({ path, definition: executionProof, driver: wrappedDriver({ exec: (sql) => { if (sql === "COMMIT") throw failure; } }) });
    assertCode(() => db.transaction((handle) => handle.run("INSERT INTO projects VALUES ('x')")), code);
    assert.equal(count(db, "projects"), 1);
    db.close();
  }
});

test("M0-DB01: a writer that holds the lock makes others wait, then fail as retryable", async (t) => {
  const { path, db, pairs: [pair] } = await executionDatabase(t, temporaryDirectory(t));
  const impatient = openDatabase({ path, definition: executionProof, busyTimeoutMs: 30 });
  t.after(() => impatient.close());
  const holder = new DatabaseSync(path);
  t.after(() => holder.close());
  holder.exec("BEGIN IMMEDIATE");
  const started = performance.now();
  const error = assertCode(() => claimTask(impatient, { ...pair, stateVersion: 0 }), "SOURCE_UNAVAILABLE");
  assert.ok(performance.now() - started >= 25);
  assert.deepEqual([error.details.reason, error.retryable], ["busy", true]);
  assert.equal(count(impatient, "attempts"), 0, "reading goes on meanwhile");
  holder.exec("ROLLBACK");
  assert.equal(claimTask(db, { ...pair, stateVersion: 0 }).status, "claimed");
});

test("O02: a process killed inside a transaction leaves no trace of it; one killed after the commit keeps it", async (t) => {
  const { path, db, pairs: [pair] } = await executionDatabase(t, temporaryDirectory(t));
  const before = everything(db);
  const walBefore = statSync(`${path}-wal`).size;
  const claim = { ...pair, stateVersion: 0 };
  const inside = startWorker(t, "claimAndHang", { path, claim, at: "beforeCommit" });
  assert.equal(await inside.next(), "before commit");
  assert.ok(statSync(`${path}-wal`).size > walBefore + 500_000, "uncommitted pages are really on disk");
  assert.equal(everything(db), before);
  assert.equal((await inside.kill()).signal, "SIGKILL");
  db.close();
  const reopened = openDatabase({ path, definition: executionProof });
  t.after(() => reopened.close());
  assert.equal(everything(reopened), before);
  assert.equal(one(reopened, "SELECT * FROM pragma_integrity_check"), "ok");

  const after = startWorker(t, "claimAndHang", { path, claim, at: "afterCommit" });
  assert.equal(await after.next(), "after commit");
  await after.kill();
  assert.deepEqual(task(reopened, pair.taskId), { state: "active", stateVersion: 1 });
  assert.deepEqual([count(reopened, "attempts"), count(reopened, "outbox")], [1, 1]);
});

test("M0-DB01: the outbox delivers again after a crash, and the consumer applies once", async (t) => {
  const directory = temporaryDirectory(t);
  const { path, db, pairs: [pair] } = await executionDatabase(t, directory);
  const consumer = await consumerDatabase(t, directory);
  claimTask(db, { ...pair, stateVersion: 0 });
  const worker = startWorker(t, "deliverAndHang", { path, consumerPath: consumer.path });
  const eventId = await worker.next();
  await worker.kill();
  const applied = () => one(consumer.db, "SELECT sum(applied) FROM effects");
  assert.deepEqual([applied(), count(db, "outbox", "delivered = 0")], [1, 1]);

  const seen = [];
  const deliver = (event) => { seen.push([event.eventId, consumeOnce(consumer.db, event, (handle) => countEffect(handle, event.topic))]); };
  assert.equal(await dispatchOutbox(db, deliver), 1);
  assert.deepEqual(seen, [[eventId, "duplicate"]], "it did arrive twice");
  assert.deepEqual([applied(), one(db, "SELECT attempts FROM outbox"), count(db, "outbox", "delivered = 0")], [1, 2, 0]);
  assert.equal(await dispatchOutbox(db, deliver), 0);
});

test("M0-DB01: a failed delivery stays pending and keeps the order; a reused event ID is a conflict", async (t) => {
  const directory = temporaryDirectory(t);
  const { db, pairs: [pair] } = await executionDatabase(t, directory);
  const consumer = await consumerDatabase(t, directory);
  const attempt = claimTask(db, { ...pair, stateVersion: 0 });
  endAttempt(db, { ...attempt, status: "completed" });
  await assert.rejects(dispatchOutbox(db, async () => { throw new RangeError("offline"); }), RangeError);
  assert.equal(count(db, "outbox", "delivered = 0"), 2);
  const events = [];
  // The consumer fails after its own first write: neither the effect nor the note may stay.
  assert.throws(() => consumeOnce(consumer.db, { eventId: "e", topic: "t", payloadRef: "p" }, (handle) => { countEffect(handle, "t"); throw new RangeError("half"); }), RangeError);
  assert.deepEqual([count(consumer.db, "inbox"), count(consumer.db, "effects")], [0, 0]);
  await dispatchOutbox(db, (event) => { events.push(event); });
  assert.deepEqual(events.map(({ topic }) => topic), ["attempt.claimed", "attempt.completed"]);
  consumeOnce(consumer.db, events[0], () => {});
  assertCode(() => consumeOnce(consumer.db, { ...events[0], payloadRef: "other" }, () => {}), "IDENTITY_CONFLICT");
});
