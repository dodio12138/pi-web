// M0-DB02 and O01: backup and restore.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backupDatabase, manifestPath, migrateDatabase, nodeSqliteDriver, openDatabase, restoreDatabase } from "../src/storage/index.ts";
import { executionProof } from "../src/storage/proof/execution.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { executionDatabase, notes, one, startWorker, temporaryDirectory, wrappedDriver } from "./support/databases.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

async function notesBackup(t, versions = 2) {
  const directory = temporaryDirectory(t);
  const path = join(directory, "notes.sqlite");
  const definition = notes(versions);
  await migrateDatabase({ path, definition, create: true });
  const db = openDatabase({ path, definition });
  db.transaction((handle) => { for (let index = 0; index < 200; index += 1) handle.run("INSERT INTO notes (body) VALUES (?)", `笔记 ${index} `.repeat(20)); });
  db.close();
  const target = join(directory, "backup.sqlite");
  const manifest = await backupDatabase({ path, definition, target });
  return { directory, path, definition, target, manifest };
}

test("M0-DB02 O01: a backup taken while another process writes is one consistent moment", async (t) => {
  const directory = temporaryDirectory(t);
  const { path, db, pairs: [pair] } = await executionDatabase(t, directory);
  // Enough pages that copying takes longer than a few commits.
  db.transaction((handle) => { for (let index = 0; index < 4000; index += 1) handle.run("INSERT INTO late_reports (attempt_id, fence, reported_status) VALUES (?, 1, 'x')", "x".repeat(4000)); });
  const commits = () => one(db, "SELECT state_version FROM tasks");
  const writer = startWorker(t, "write", { path, ...pair });
  await writer.next();
  let during = 0;
  for (let round = 0; during === 0; round += 1) {
    assert.ok(round < 50, "the writer never committed during a copy");
    const target = join(directory, `backup-${round}.sqlite`);
    const driver = wrappedDriver({ backup: async (copy) => {
      const before = commits();
      await copy();
      during = commits() - before;
    } });
    await backupDatabase({ path, definition: executionProof, target, driver });
    const restored = join(directory, `restored-${round}.sqlite`);
    await restoreDatabase({ backup: target, definition: executionProof, target: restored });
    const copy = openDatabase({ path: restored, definition: executionProof });
    // Every change of state wrote one event in the same transaction.
    assert.equal(one(copy, "SELECT count(*) FROM outbox"), one(copy, "SELECT state_version FROM tasks"));
    assert.equal(one(copy, "SELECT count(*) FROM late_reports WHERE length(attempt_id) = 4000"), 4000);
    copy.close();
    rmSync(target);
    rmSync(restored);
  }
  t.diagnostic(`${during} commits while the pages were copied`);
  const { signal } = await writer.kill();
  assert.equal(signal, "SIGKILL", "the writer was still running, undisturbed");
});

test("M0-DB02 O01: a backup restores to a new place and works there", async (t) => {
  const { directory, path, definition, target, manifest } = await notesBackup(t);
  assert.deepEqual(readdirSync(directory).sort(), ["backup.sqlite", "backup.sqlite.manifest.json", "notes.sqlite"], "one file and its manifest, nothing temporary");
  assert.deepEqual([readFileSync(path)[18], readFileSync(target)[18]], [2, 1], "the copy is not in WAL mode, so the one file is all of it");
  assert.deepEqual([manifest.database, manifest.databaseVersion, manifest.sizeBytes], ["notes", 2, statSync(target).size]);
  chmodSync(target, 0o400);
  const restored = join(directory, "restored.sqlite");
  assert.deepEqual(await restoreDatabase({ backup: target, definition, target: restored }), manifest);
  const [original, copy] = [path, restored].map((file) => openDatabase({ path: file, definition }));
  t.after(() => { original.close(); copy.close(); });
  const rows = (db) => db.read((handle) => JSON.stringify([handle.all("SELECT * FROM notes"), handle.all("SELECT * FROM tags")]));
  assert.equal(rows(copy), rows(original));
  copy.transaction((handle) => handle.run("DELETE FROM notes"));
  assert.equal(one(original, "SELECT count(*) FROM notes"), 201, "the two are separate");
  assert.equal(one(copy, "SELECT * FROM pragma_integrity_check"), "ok");
  assert.equal(statSync(restored).mode & 0o777, 0o600);
});

test("M0-DB02: an older backup is restored as it was, then migrated; a newer one is refused", async (t) => {
  const { directory, target } = await notesBackup(t, 2);
  const restored = join(directory, "restored.sqlite");
  await restoreDatabase({ backup: target, definition: notes(3), target: restored });
  await migrateDatabase({ path: restored, definition: notes(3), backupDirectory: directory });
  openDatabase({ path: restored, definition: notes(3) }).close();
  await assertCodeAsync(restoreDatabase({ backup: target, definition: notes(1), target: join(directory, "no.sqlite") }), "UNSUPPORTED_VERSION");
  await assertCodeAsync(restoreDatabase({ backup: target, definition: executionProof, target: join(directory, "no.sqlite") }), "INVALID_SCHEMA", "database.wrongApplication");
  assert.equal(existsSync(join(directory, "no.sqlite")), false);
});

test("M0-DB02: neither a backup nor a restore replaces anything", async (t) => {
  const { directory, path, definition, target } = await notesBackup(t);
  const busy = join(directory, "busy.sqlite");
  // A leftover journal counts too: SQLite would apply it to the new file.
  for (const suffix of ["", "-wal", "-journal", "-shm"]) {
    writeFileSync(`${busy}${suffix}`, "mine");
    await assertCodeAsync(backupDatabase({ path, definition, target: busy }), "INVALID_SCHEMA", "file.exists");
    await assertCodeAsync(restoreDatabase({ backup: target, definition, target: busy }), "INVALID_SCHEMA", "file.exists");
    assert.equal(readFileSync(`${busy}${suffix}`, "utf8"), "mine");
    rmSync(`${busy}${suffix}`);
  }
  await assertCodeAsync(restoreDatabase({ backup: target, definition, target: path }), "INVALID_SCHEMA", "file.exists");
  // Somebody creates the target while the copy is being made.
  const racing = wrappedDriver({ backup: async (copy) => { await copy(); writeFileSync(busy, "mine"); } });
  await assertCodeAsync(backupDatabase({ path, definition, target: busy, driver: racing }), "INVALID_SCHEMA", "file.exists");
  assert.equal(readFileSync(busy, "utf8"), "mine");
  assert.deepEqual(readdirSync(directory).filter((name) => name.includes(".tmp-")), []);
});

test("M0-DB02: a backup killed half way is not mistaken for one", async (t) => {
  const { directory, path, definition } = await notesBackup(t);
  const target = join(directory, "second.sqlite");
  const worker = startWorker(t, "backupAndHang", { path, target });
  assert.equal(await worker.next(), "copied");
  await worker.kill();
  assert.equal(existsSync(target), false);
  await backupDatabase({ path, definition, target });
  // Killed between its two files, it would lack the manifest.
  rmSync(manifestPath(target));
  await assertCodeAsync(restoreDatabase({ backup: target, definition, target: join(directory, "restored.sqlite") }), "SOURCE_INCOMPLETE");
});

test("M0-DB02: a truncated or altered backup is refused, wherever the damage is", async (t) => {
  const { directory, definition, target } = await notesBackup(t);
  t.diagnostic(`seed ${SEED}`);
  const random = seededRandom();
  const good = readFileSync(target);
  const restored = join(directory, "restored.sqlite");
  const refuses = async (bytes, name) => {
    writeFileSync(target, bytes);
    const error = await assertCodeAsync(restoreDatabase({ backup: target, definition, target: restored }), "INTEGRITY_FAILED");
    assert.equal(error.code, "INTEGRITY_FAILED", `${name}, seed ${SEED}`);
    assert.deepEqual(readdirSync(directory).filter((file) => /restored|\.tmp-/.test(file)), []);
  };
  for (const length of [0, 1, 99, 4096, good.length - 4096, good.length - 1, random.below(good.length)]) await refuses(good.subarray(0, length), `cut to ${length}`);
  await refuses(Buffer.concat([good, Buffer.alloc(1)]), "one byte longer");
  for (let round = 0; round < 40; round += 1) {
    const bytes = Buffer.from(good);
    const at = random.below(bytes.length);
    bytes[at] ^= 1 << random.below(8);
    await refuses(bytes, `bit changed at ${at}`);
  }
  // Why the digest is needed: SQLite itself sees nothing wrong with a changed letter.
  const letter = Buffer.from(good);
  letter[letter.indexOf("first")] = "F".charCodeAt(0);
  writeFileSync(target, letter);
  const check = new DatabaseSync(target, { readOnly: true });
  assert.equal(check.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  check.close();
  await refuses(letter, "a letter");
  writeFileSync(target, good);
  await restoreDatabase({ backup: target, definition, target: restored });
});

test("M0-DB02: a missing, damaged or foreign manifest is refused", async (t) => {
  const { directory, definition, target, manifest } = await notesBackup(t);
  const restore = () => restoreDatabase({ backup: target, definition, target: join(directory, "restored.sqlite") });
  for (const [text, code] of [
    ["", "INVALID_SCHEMA"], ["{", "INVALID_SCHEMA"], ["[]", "INVALID_SCHEMA"], ["null", "INVALID_SCHEMA"], [" ".repeat(5000), "INVALID_SCHEMA"],
    [JSON.stringify({ ...manifest, extra: 1 }), "INVALID_SCHEMA"], [JSON.stringify({ ...manifest, database: "other" }), "INVALID_SCHEMA"],
    [JSON.stringify({ ...manifest, schemaVersion: 2, added: true }), "UNSUPPORTED_VERSION"],
    [JSON.stringify({ ...manifest, databaseVersion: 1 }), "INTEGRITY_FAILED"], [JSON.stringify({ ...manifest, sizeBytes: 5 }), "INTEGRITY_FAILED"],
    [JSON.stringify({ ...manifest, digest: `sha256:${"0".repeat(64)}` }), "INTEGRITY_FAILED"],
  ]) {
    writeFileSync(manifestPath(target), text);
    await assertCodeAsync(restore(), code);
  }
  rmSync(manifestPath(target));
  await assertCodeAsync(restore(), "SOURCE_INCOMPLETE");
  writeFileSync(manifestPath(target), JSON.stringify(manifest));
  rmSync(target);
  await assertCodeAsync(restore(), "SOURCE_UNAVAILABLE");
});

test("M0-DB02: a database that is itself broken gives no backup", async (t) => {
  const { directory, path, definition } = await notesBackup(t);
  const orphan = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  orphan.exec("INSERT INTO tags VALUES (12345, 'orphan')");
  orphan.close();
  const target = join(directory, "second.sqlite");
  await assertCodeAsync(backupDatabase({ path, definition, target }), "INTEGRITY_FAILED");
  assert.deepEqual(readdirSync(directory).filter((name) => /second/.test(name)), []);
  const gone = { ...nodeSqliteDriver, backup: async () => { throw new Error("disk"); } };
  await assertCodeAsync(backupDatabase({ path, definition, target, driver: gone }), "SOURCE_UNAVAILABLE");
  await assertCodeAsync(backupDatabase({ path: join(directory, "none.sqlite"), definition, target }), "SOURCE_UNAVAILABLE");
  await assertCodeAsync(backupDatabase({ path, definition, target: "relative.sqlite" }), "INVALID_SCHEMA", "path.notAbsolute");
});
