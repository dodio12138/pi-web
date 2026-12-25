// ST-302, O01, C08: backing up, restoring and upgrading the context database.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backupContext, contextDatabase, upgradeContext } from "../src/context/index.ts";
import { initStudio } from "../src/registry/index.ts";
import { backupDatabase, defineDatabase, manifestPath, openDatabase } from "../src/storage/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { studio } from "./support/cli.mjs";
import { copiesSetting } from "./support/contexts.mjs";
import { startWorker } from "./support/databases.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";

/** The database as a later build has it. */
const LATER = defineDatabase({ ...contextDatabase, migrations: [...contextDatabase.migrations, { version: 3, name: "later", sql: "ALTER TABLE sessions ADD COLUMN note TEXT NOT NULL DEFAULT 'new'; CREATE TRIGGER ended AFTER INSERT ON sessions BEGIN UPDATE sessions SET note = 'trigger'; END; UPDATE sessions SET note = 'migrated';" }] });

const refused = async (work, code, pattern) => assert.match((await assertCodeAsync(work, code)).message, pattern);

test("ST-302, O01: a backup comes back without what was deleted or taken out since, and what it replaces is kept", async (t) => {
  const { database, place, fresh, session, assign, record, read, remove, erase, backup, restore, listed } = await copiesSetting(t);
  const ids = {};
  for (const name of ["kept", "removed", "moved", "deleted"]) {
    ids[name] = (await assign(session(name), "a")).sessionId;
    await record(ids[name]);
  }
  const old = await backup();
  const before = await read(ids.kept, "a");
  await remove(ids.removed);
  const moved = (await assign(session("moved"), "b")).sessionId;
  await erase(ids.deleted);
  const late = (await assign(session("late"), "a")).sessionId;
  await record(late);
  const latest = await read(late, "a");

  const now = readFileSync(database);
  const replaced = fresh();
  const expected = { isWritten: false, records: 3, deleted: [ids.deleted], ended: [ids.removed, ids.moved], missing: [moved, late], missingNotes: 0, replaced: null };
  const sorted = (result) => ({ ...result, ended: [...result.ended].sort(), missing: [...result.missing].sort() });
  assert.deepEqual(sorted(await restore(old, { apply: false, replaced })), sorted(expected));
  assert.ok(!existsSync(replaced) && readFileSync(database).equals(now));
  assert.deepEqual(sorted(await restore(old, { replaced })), sorted({ ...expected, isWritten: true, replaced: "backup" }));
  assert.deepEqual(await read(ids.kept, "a"), before);
  assert.deepEqual([await listed("a"), await listed("b")], [[ids.kept], []]);
  assert.deepEqual(await listed(), [ids.kept, ids.removed, ids.moved].sort());
  for (const id of [ids.removed, ids.moved, ids.deleted, late]) await assertCodeAsync(read(id, "a"), "NOT_FOUND_OR_DENIED");
  assert.equal((await record(ids.kept)).status, "unchanged");
  assert.deepEqual(readdirSync(place).filter((name) => name.startsWith(".")), [], "nothing temporary is left");
  assert.deepEqual(readdirSync(dirname(database)), ["context.sqlite"]);

  // What was replaced is a backup like any other.
  assert.equal((await restore(replaced)).records, 5);
  assert.deepEqual(await read(late, "a"), latest);
});

test("ST-302: a damaged or missing database is replaced, too, and a damaged one is kept as it was", async (t) => {
  const { database, fresh, session, assign, record, read, erase, backup, restore, listed } = await copiesSetting(t);
  const [kept, gone] = [(await assign(session("kept"), "a")).sessionId, (await assign(session("gone"), "a")).sessionId];
  await record(kept);
  const old = await backup();
  const before = await read(kept, "a");
  await erase(gone);
  const damages = {
    garbage: () => writeFileSync(database, "garbage ".repeat(2000)),
    "cut short": () => truncateSync(database, 9000),
    empty: () => truncateSync(database, 0),
    "gone, but not its journal": () => {
      // A real one, which SQLite would apply to whatever file is there.
      const db = new DatabaseSync(database);
      db.exec("UPDATE sessions SET host_session_id = 'of the old journal'");
      const journal = readFileSync(`${database}-wal`);
      db.close();
      rmSync(database);
      writeFileSync(`${database}-wal`, journal);
    },
  };
  for (const [name, damage] of Object.entries(damages)) {
    damage();
    const file = existsSync(database) ? "" : "-wal";
    const bytes = readFileSync(`${database}${file}`);
    assert.equal((await restore(old, { apply: false })).missing, null, name);
    const replaced = fresh();
    assert.equal((await restore(old, { replaced })).replaced, "damagedFiles", name);
    assert.ok(readFileSync(`${replaced}${file}`).equals(bytes), name);
    assert.deepEqual([await listed(), await read(kept, "a")], [[kept], before], name);
  }
  rmSync(database);
  assert.deepEqual(await restore(old), { isWritten: true, records: 1, deleted: [gone], ended: [], missing: [], missingNotes: 0, replaced: "nothing" });
  assert.deepEqual(await listed("a"), [kept]);
});

test("ST-302: only a sound backup of this Studio is restored, and no file of the person's is overwritten or reached by a link", async (t) => {
  const { studioRoot, database, place, fresh, session, assign, record, backup, restore, listed } = await copiesSetting(t);
  await refused(backupContext({ studioRoot, to: fresh() }), "SOURCE_UNAVAILABLE", /nothing to back up/);
  const { sessionId } = await assign(session("s"), "a");
  await record(sessionId);
  const good = await backup();

  const other = join(place, "other-studio");
  const { studioId } = await initStudio({ path: other, name: "Other" });
  const foreign = fresh();
  await backupDatabase({ path: database, definition: contextDatabase, target: foreign, studioId });
  await refused(restore(foreign), "PERMISSION_DENIED", /another Studio/);
  const unsaid = fresh();
  await backupDatabase({ path: database, definition: contextDatabase, target: unsaid });
  await refused(restore(unsaid), "PERMISSION_DENIED", /does not say/);

  const copy = (change) => { const path = fresh(); copyFileSync(good, path); copyFileSync(manifestPath(good), manifestPath(path)); change(path); return path; };
  await assertCodeAsync(restore(copy((path) => { const bytes = readFileSync(path); bytes[bytes.length - 100] ^= 1; writeFileSync(path, bytes); })), "INTEGRITY_FAILED");
  await assertCodeAsync(restore(copy((path) => truncateSync(path, 5000))), "INTEGRITY_FAILED");
  await refused(restore(copy((path) => rmSync(manifestPath(path)))), "SOURCE_INCOMPLETE", /never finished/);
  await refused(restore(database), "SOURCE_INCOMPLETE", /never finished/);
  /** With a manifest that fits what was changed. */
  const forged = async (sql) => {
    const path = fresh();
    copyFileSync(good, path);
    const db = new DatabaseSync(path);
    db.exec(sql);
    db.close();
    const bytes = readFileSync(path);
    const manifest = { ...JSON.parse(readFileSync(manifestPath(good), "utf8")), sizeBytes: bytes.length, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
    writeFileSync(manifestPath(path), JSON.stringify(manifest));
    return path;
  };
  await assertCodeAsync(restore(await forged("PRAGMA application_id = 1")), "INVALID_SCHEMA");
  await assertCodeAsync(restore(await forged("PRAGMA user_version = 9")), "UNSUPPORTED_VERSION");
  await assertCodeAsync(restore(await forged("PRAGMA foreign_keys = OFF; DELETE FROM branches")), "INTEGRITY_FAILED");
  assert.equal((await restore(await forged("SELECT 1"), { apply: false })).records, 1, "the forging itself is no reason");

  symlinkSync(good, join(place, "link"));
  symlinkSync(join(place, "nowhere"), join(place, "dangling"));
  symlinkSync(join(studioRoot, ".studio"), join(place, "inside"));
  await assertCodeAsync(restore(join(place, "link")), "PERMISSION_DENIED");
  for (const path of ["link", "dangling"]) {
    await assertCodeAsync(backupContext({ studioRoot, to: join(place, path) }), "PERMISSION_DENIED");
    await assertCodeAsync(restore(good, { replaced: join(place, path) }), "PERMISSION_DENIED");
  }
  const bytes = readFileSync(good);
  for (const work of [() => backupContext({ studioRoot, to: good }), () => restore(good, { replaced: good })]) await refused(work(), "DIRTY_CONFLICT", /here already/);
  // Where a deletion has to reach every file, no old copy may lie.
  for (const path of [join(studioRoot, ".studio/db/copy.sqlite"), join(place, "inside/copy.sqlite")]) {
    await assertCodeAsync(backupContext({ studioRoot, to: path }), "INVALID_SCHEMA");
    await assertCodeAsync(restore(good, { replaced: path }), "INVALID_SCHEMA");
  }
  await assertCodeAsync(backupContext({ studioRoot, to: join(place, "none/copy.sqlite") }), "SOURCE_UNAVAILABLE");
  assert.ok(readFileSync(good).equals(bytes));
  assert.deepEqual(await listed(), [sessionId]);
  assert.deepEqual(readdirSync(dirname(database)), ["context.sqlite"]);
});

test("ST-302: killed right before its commit, a restoring changed nothing; a removal that it met on the way counts", async (t) => {
  const { studioRoot, fresh, session, assign, record, backup, restore, listed, read } = await copiesSetting(t);
  const { sessionId } = await assign(session("s"), "a");
  await record(sessionId);
  const old = await backup();
  const run = async (options, ...args) => {
    const worker = startWorker(t, "run", { studioRoot, ...options, work: [["command", { args: ["session", ...args, "--studio", studioRoot, "--apply"] }]] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    assert.ok((await worker.next()).step);
    await worker.kill();
  };
  await run({ stopAtCommit: true }, "restore", old, "--replaced", fresh());
  assert.deepEqual([await listed("a"), (await read(sessionId, "a")).events.length], [[sessionId], 7]);
  // Killed after the database, before the log.
  await run({ stopAt: 0 }, "remove", sessionId);
  assert.equal(readdirSync(join(studioRoot, ".studio/local/sessions")).length, 1);
  await restore(old);
  assert.deepEqual([await listed("a"), await listed()], [[], [sessionId]]);
});

test("ST-302: while others assign, record, take out and delete, restoring undoes nothing that they said was done", { timeout: 60_000 }, async (t) => {
  const { studioRoot, projects, session, assign, record, backup, restore, listed } = await copiesSetting(t);
  const names = Array.from({ length: 8 }, (_, index) => `s${index}`);
  const ids = [];
  for (const name of names) ids.push((await assign(session(name), "a")).sessionId);
  await record(ids[0]);
  const old = await backup();
  const work = [0, 1].map((half) => ids.filter((_, index) => index % 2 === half).flatMap((id, index) => [
    ["command", { args: ["session", index % 2 ? "remove" : "delete", id, "--studio", studioRoot, "--apply", "--json"] }],
    ["command", { args: ["session", "assign", session(`${id}-new`), "--project", projects.b, "--studio", studioRoot, "--apply", "--json"] }],
  ]));
  const workers = work.map((list) => startWorker(t, "run", { studioRoot, work: list }, REGISTRY_WORKER));
  for (const worker of workers) await worker.next();
  for (const worker of workers) worker.go();
  let isOver = false;
  const reports = Promise.all(workers.map((worker) => worker.next())).then((all) => { isOver = true; return all.flat(); });
  let restored = 0;
  do {
    await restore(old).then(() => { restored += 1; }, (error) => { if (!error.retryable) throw error; });
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (!isOver);
  for (const { code, text } of await reports) assert.ok(code === 0 || JSON.parse(text).error.retryable, text);
  t.diagnostic(`${restored} times restored meanwhile`);
  for (const round of [0, 1]) {
    assert.deepEqual(await listed("a"), [], `round ${round}`);
    assert.equal((await listed()).filter((id) => ids.includes(id)).length, 4, "taken out, and those that were deleted are gone");
    await restore(old);
  }
});

test("ST-302, C08: whatever is done and restored in whatever order, a project reads only what is in it by the last word", { timeout: 60_000 }, async (t) => {
  const { database, session, assign, remove, erase, backup, restore, listed } = await copiesSetting(t);
  const { pick } = seededRandom();
  /** The record of each session that a project reads now, with the number of this time in the project. */
  let open = new Map();
  let times = 0;
  const ended = new Set();
  const deleted = new Set();
  const saved = [];
  const close = (name) => { if (open.has(name)) ended.add(open.get(name).time); open.delete(name); };
  await assign(session("s0"), "a").then(({ sessionId }) => open.set("s0", { sessionId, project: "a", time: times += 1 }));
  for (let step = 0; step < 50; step += 1) {
    const name = pick(["s0", "s1", "s2"]);
    const action = pick(["assign", "assign", "assign", "remove", "erase", "backup", "restore", "by hand"]);
    if (action === "assign") {
      const project = pick(["a", "b"]);
      const { status, sessionId } = await assign(session(name), project);
      assert.ok(!deleted.has(sessionId));
      if (status !== "unchanged") {
        close(name);
        open.set(name, { sessionId, project, time: times += 1 });
      } else assert.equal(open.get(name).project, project);
    } else if (action === "remove" && open.has(name)) {
      await remove(open.get(name).sessionId);
      close(name);
    } else if (action === "erase") {
      const id = pick(await listed());
      if (id === undefined) continue;
      await erase(id);
      deleted.add(id);
      for (const [key, { sessionId }] of open) if (sessionId === id) close(key);
    } else if (action === "backup") {
      const path = await backup();
      const copy = `${path}.copy`;
      copyFileSync(database, copy);
      saved.push({ path, copy, open: new Map(open) });
    } else if (["restore", "by hand"].includes(action) && saved.length > 0) {
      const from = pick(saved);
      if (action === "restore") await restore(from.path);
      else copyFileSync(from.copy, database);
      // What is not in the older one is lost, but had not ended: it may come back with another copy.
      open = new Map([...from.open].filter(([, { sessionId, time }]) => !ended.has(time) && !deleted.has(sessionId)));
    }
    for (const project of ["a", "b"]) {
      assert.deepEqual(await listed(project), [...open.values()].filter((one) => one.project === project).map(({ sessionId }) => sessionId).sort(), `step ${step}, ${action}, seed ${SEED}`);
    }
    assert.ok((await listed()).every((id) => !deleted.has(id)));
  }
});

test("ST-302, O01: an older database is upgraded only when asked, with a backup, and its backup is restored into the later version", async (t) => {
  const { studioRoot, database, place, session, assign, record, read, erase, backup, restore } = await copiesSetting(t);
  const [kept, gone] = [(await assign(session("kept"), "a")).sessionId, (await assign(session("gone"), "a")).sessionId];
  for (const id of [kept, gone]) await record(id);
  const old = await backup();
  await erase(gone);
  const upgrade = (options) => upgradeContext({ studioRoot, to: place, definition: LATER, ...options });
  assert.deepEqual(await upgradeContext({ studioRoot, to: place, apply: true }), { status: "unchanged", isWritten: false, from: 2, to: 2, backup: null });
  const bytes = readFileSync(database);
  assert.deepEqual(await upgrade(), { status: "changed", isWritten: false, from: 2, to: 3, backup: null });
  await assertCodeAsync(upgrade({ to: join(place, "none"), apply: true }), "SOURCE_UNAVAILABLE");
  await assertCodeAsync(upgrade({ to: join(studioRoot, ".studio/db"), apply: true }), "INVALID_SCHEMA");
  assert.ok(readFileSync(database).equals(bytes));

  const done = await upgrade({ apply: true });
  assert.deepEqual([done.status, done.isWritten, done.from, done.to], ["changed", true, 2, 3]);
  assert.equal((await upgrade({ apply: true })).status, "unchanged");
  const rows = () => {
    const db = openDatabase({ path: database, definition: LATER });
    try {
      return db.read((handle) => [handle.all("SELECT session_id, note FROM sessions").map((row) => ({ ...row })), handle.get("SELECT count(*) AS events FROM source_events").events, handle.get("SELECT count(*) AS triggers FROM sqlite_schema WHERE type = 'trigger'").triggers]);
    } finally {
      db.close();
    }
  };
  const expected = [[{ session_id: kept, note: "migrated" }], 7, 1];
  assert.deepEqual(rows(), expected);
  // This build is the older one now: it neither reads nor replaces it.
  await refused(read(kept), "UNSUPPORTED_VERSION", /newer build/);
  await refused(restore(old), "UNSUPPORTED_VERSION", /newer build/);
  // An older backup, also the upgrade's own, is brought forward and loses what was deleted since.
  for (const from of [old, done.backup]) {
    assert.equal((await restore(from, { definition: LATER })).records, 1);
    assert.deepEqual(rows(), expected);
  }
  // And one goes into a database that was not upgraded yet.
  rmSync(database);
  await restore(old);
  await restore(old, { definition: LATER });
  assert.deepEqual(rows(), expected);
});

test("ST-302: the command line backs up, shows what a restoring would do, and does it", async (t) => {
  const { studioRoot, fresh, session, assign, record, erase, remove } = await copiesSetting(t);
  const [one, two] = [(await assign(session("one"), "a")).sessionId, (await assign(session("two"), "a")).sessionId];
  await record(one);
  const run = (code, ...args) => studio(["session", ...args, "--studio", studioRoot], code);
  const to = fresh();
  assert.match(await run(0, "backup", "--to", to), /^Backed up and checked: \d+ bytes, sha256:/);
  assert.match(await run(1, "backup", "--to", to), /^DIRTY_CONFLICT: There is a file with this name here already/);
  await erase(one);
  await remove(two);
  const replaced = fresh();
  const preview = await run(0, "restore", to, "--replaced", replaced);
  assert.match(preview, new RegExp(`would be 1 record\\.\nDeleted since the backup, so not restored:\n {2}${one}\nTaken out since the backup[^\n]*\n {2}${two}\n[^]*Preview only`));
  assert.match(await run(0, "restore", to, "--replaced", replaced, "--apply"), /There are 1 record[^]*in the file you named, as a backup\.\n$/);
  assert.match(await run(0, "upgrade", "--to", dirname(to), "--apply"), /this version already/);
  assert.match(await run(0, "new-log", "--apply"), /is there\. Nothing changed/);
  for (const args of [["backup"], ["restore", to], ["restore", "--replaced", replaced], ["upgrade"], ["new-log", "x"], ["backup", "--to", to, "--apply"]]) assert.match(await run(2, ...args), /^Usage:/);
});
