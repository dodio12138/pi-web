// Creating, migrating and rebuilding databases. All of it happens in one write
// transaction, so another process sees the old database or the new one, and a
// crash or a failing step leaves the old one.

import { constants } from "node:fs";
import { copyFile, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StudioError, invalid } from "#protocol/errors.ts";
import type { StudioId } from "#protocol/ids.ts";
import { type BackupManifest, assertIntact, copyDatabase, manifestPath } from "#storage/backup.ts";
import { SIDECARS, type ReadHandle, type WriteHandle, assertDatabasePath, assertNoOrphans, assertSafeFor, commit, databaseFileState, enableWal, notCreatedYet, openConnection, probeStorage, rollback, setForeignKeys, withHandle } from "#storage/connection.ts";
import { CREATE_HISTORY, type DatabaseDefinition, HISTORY_TABLE, assertApplication, assertStillOpens, documentType, inspectHistory, latestVersion, migrationChecksum } from "#storage/definition.ts";
import { nodeSqliteDriver, type SqlConnection, type SqlDriver } from "#storage/driver.ts";
import { damaged, isBusy, sqliteCode } from "#storage/errors.ts";
import { assertFreeTarget, disk, fileError, publishFile, sync, temporaryPath } from "#storage/files.ts";

const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
/** Short, because SQLite's own wait blocks the thread, and the lock's holder may live on this thread. */
const STEP_BUSY_TIMEOUT_MS = 20;

async function untilFree<T>(deadline: number, step: () => T): Promise<T> {
  for (;;) {
    try {
      return step();
    } catch (error) {
      if (!isBusy(error) || !(Date.now() < deadline)) throw error;
    }
    await delay(10);
  }
}

/** Opens a connection that holds the write lock, with foreign keys off as SQLite's table-rebuild recipe requires. */
async function lockForMigration(driver: SqlDriver, path: string, deadline: number, isOurs: (connection: SqlConnection) => void): Promise<SqlConnection> {
  // SQLite would create the file readable by everybody.
  await open(path, "a", 0o600).then((file) => file.close()).catch((error: unknown) => { throw fileError(error); });
  const connection = await untilFree(deadline, () => openConnection(driver, path, { readOnly: false, busyTimeoutMs: STEP_BUSY_TIMEOUT_MS }));
  try {
    await untilFree(deadline, () => {
      rollback(connection);
      connection.exec("BEGIN");
      // Before WAL, which would already change a file that is not ours.
      isOurs(connection);
      connection.exec("ROLLBACK");
    });
    await untilFree(deadline, () => enableWal(connection));
    // It has no effect inside a transaction. The check before the commit takes its place.
    setForeignKeys(connection, false);
    await untilFree(deadline, () => connection.exec("BEGIN IMMEDIATE"));
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

function applyMigrations(connection: SqlConnection, definition: DatabaseDefinition, from: number): number[] {
  if (from === 0) {
    connection.exec(`PRAGMA application_id = ${definition.applicationId}`);
    connection.exec(CREATE_HISTORY);
  }
  const pending = definition.migrations.slice(from);
  for (const migration of pending) {
    try {
      connection.exec(migration.sql);
      if (!connection.inTransaction) throw new TypeError("The migration ended its transaction");
      assertNoOrphans(connection);
      connection.run(`INSERT INTO ${HISTORY_TABLE} (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)`,
        migration.version, migration.name, migrationChecksum(migration), new Date().toISOString());
      connection.exec(`PRAGMA user_version = ${migration.version}`);
    } catch (error) {
      // Lack of space, a lock and damage keep their own code; the rest is the migration's fault.
      if (error instanceof StudioError && !["UNKNOWN", "INVALID_SCHEMA"].includes(error.code)
        && !(error.code === "INTEGRITY_FAILED" && error.cause === undefined)) throw error;
      throw invalid([{ pointer: `/migrations/${migration.version - 1}`, rule: "migration.failed" }], documentType(definition), error);
    }
  }
  return pending.map(({ version }) => version);
}

export interface MigrateOptions {
  path: string;
  definition: DatabaseDefinition;
  /** Allow a database that does not exist yet. Leave it out where one is expected: a missing file is then an error, not a fresh start. */
  create?: boolean;
  /** Where to back up an authoritative database that is about to change. Required for that case. */
  backupDirectory?: string;
  /** For the manifest of that backup. */
  studioId?: StudioId<"studio">;
  /** How long to wait for other processes, one that is migrating included. */
  lockTimeoutMs?: number;
  driver?: SqlDriver;
}

export interface MigrationResult {
  from: number;
  to: number;
  applied: number[];
  backup?: { path: string; manifest: BackupManifest };
}

export async function migrateDatabase({
  path, definition, create = false, backupDirectory, studioId, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS, driver = nodeSqliteDriver,
}: MigrateOptions): Promise<MigrationResult> {
  const deadline = Date.now() + lockTimeoutMs;
  const state = databaseFileState(path);
  if (state !== "present" && !create) {
    throw state === "empty" ? notCreatedYet() : new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "The database does not exist." });
  }
  assertSafeFor(definition, probeStorage(driver)); // Before a file is created.
  const connection = await lockForMigration(driver, path, deadline, (candidate) => {
    if (inspectHistory(candidate, definition) === 0 && !create) throw notCreatedYet();
  });
  try {
    // Again under the lock: another process may just have done it.
    const from = inspectHistory(connection, definition);
    const to = latestVersion(definition);
    if (from === to) {
      rollback(connection);
      return { from, to, applied: [] };
    }
    let backup: MigrationResult["backup"];
    if (definition.authority === "authoritative" && from > 0) {
      if (backupDirectory === undefined) throw invalid([{ pointer: "/backupDirectory", rule: "migration.backupRequired" }], "MigrateOptions");
      // The lock is held, so nothing can be written between the backup and the migration.
      backup = await backUpBefore(driver, path, definition, from, backupDirectory, studioId);
    }
    const applied = applyMigrations(connection, definition, from);
    assertStillOpens(connection, definition);
    assertIntact(connection);
    commit(connection);
    return { from, to, applied, ...(backup ? { backup } : {}) };
  } catch (error) {
    rollback(connection);
    throw error;
  } finally {
    connection.close();
  }
}

async function backUpBefore(driver: SqlDriver, path: string, definition: DatabaseDefinition, from: number, directory: string, studioId?: StudioId<"studio">) {
  assertDatabasePath(directory);
  await mkdir(directory, { recursive: true }).catch((error: unknown) => { throw fileError(error); });
  const target = join(directory, `${definition.name}-v${from}-${randomUUID()}.sqlite`);
  return { path: target, manifest: await copyLocked(driver, path, definition, target, studioId) };
}

/** A backup by a second connection, while the first holds the write lock and has changed nothing yet. */
async function copyLocked(driver: SqlDriver, path: string, definition: DatabaseDefinition, target: string, studioId?: StudioId<"studio">): Promise<BackupManifest> {
  const source = openConnection(driver, path, { readOnly: false, busyTimeoutMs: STEP_BUSY_TIMEOUT_MS });
  try {
    return await copyDatabase(driver, source, definition, target, studioId);
  } finally {
    source.close();
  }
}

/** One process at a time may put another file in the place of a damaged one. SQLite's own lock is freed when its holder dies. */
async function whileReplacing<T>(driver: SqlDriver, path: string, deadline: number, work: () => Promise<T>): Promise<T> {
  const lock = await untilFree(deadline, () => driver.open(`${path}.rebuild-lock`, { readOnly: false, busyTimeoutMs: STEP_BUSY_TIMEOUT_MS }));
  try {
    await untilFree(deadline, () => lock.exec("BEGIN EXCLUSIVE"));
    return await work();
  } finally {
    lock.close();
  }
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Drops everything in the database. Dropping a virtual table takes its shadow tables with it. */
function dropAll(connection: SqlConnection): void {
  const names = (sql: string) => connection.all<{ name: string }>(sql).map(({ name }) => quoted(name));
  for (const name of names("SELECT name FROM sqlite_schema WHERE type = 'trigger'")) connection.exec(`DROP TRIGGER ${name}`);
  for (const name of names("SELECT name FROM sqlite_schema WHERE type = 'view'")) connection.exec(`DROP VIEW ${name}`);
  for (const type of ["virtual", "table"]) {
    for (const name of names(`SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = '${type}' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`)) connection.exec(`DROP TABLE ${name}`);
  }
}

export interface RebuildOptions {
  path: string;
  definition: DatabaseDefinition;
  /** Fills the empty index from its authority, inside the same transaction. */
  populate: (handle: WriteHandle) => void;
  lockTimeoutMs?: number;
  driver?: SqlDriver;
}

/**
 * Builds a derived database again, whatever its version or history. Processes
 * that have it open keep working and see the new content at once. Only a damaged
 * file is replaced, and it is moved aside, never deleted.
 */
export async function rebuildDatabase(options: RebuildOptions): Promise<{ quarantined: string | null }> {
  const { path, definition, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS, driver = nodeSqliteDriver } = options;
  if (definition.authority !== "rebuildable") {
    throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "storage.rebuildAuthoritative" }, { message: "An authoritative database cannot be rebuilt; restore a backup." });
  }
  assertDatabasePath(path);
  const deadline = Date.now() + lockTimeoutMs;
  const inPlace = () => rebuildInPlace(options, driver, deadline);
  try {
    await inPlace();
    return { quarantined: null };
  } catch (error) {
    if (error instanceof CallerFailed) throw error.cause;
    if (!isDamage(error)) throw error;
  }
  return whileReplacing(driver, path, deadline, async () => {
    try {
      await inPlace(); // Somebody else may have replaced it while we waited.
      return { quarantined: null };
    } catch (error) {
      if (!isDamage(error)) throw error;
    }
    const quarantined = `${path}.damaged-${randomUUID()}`;
    for (const suffix of ["", ...SIDECARS]) {
      if (await stat(`${path}${suffix}`).then(() => true, () => false)) {
        await rename(`${path}${suffix}`, `${quarantined}${suffix}`).catch((error: unknown) => { throw fileError(error); });
      }
    }
    await inPlace();
    return { quarantined };
  }).catch((error: unknown) => { throw error instanceof CallerFailed ? error.cause : error; });
}

const isDamage = (error: unknown) => error instanceof StudioError && error.code === "INTEGRITY_FAILED";

/** The caller's own failure, whatever its code: no reason to call the file damaged. */
class CallerFailed extends Error {
  constructor(cause: unknown) {
    super("the caller's part failed", { cause });
  }
}

async function rebuildInPlace({ path, definition, populate }: RebuildOptions, driver: SqlDriver, deadline: number): Promise<void> {
  databaseFileState(path);
  const connection = await lockForMigration(driver, path, deadline, (candidate) => {
    // A new file is fine, a different database is not; its version and history do not matter.
    const { objects } = candidate.get<{ objects: number }>("SELECT count(*) AS objects FROM sqlite_schema")!;
    if (objects > 0) assertApplication(candidate, definition);
  });
  try {
    try {
      dropAll(connection);
    } catch (error) {
      // It is our own database, so what cannot even be dropped is broken: a virtual table without its shadow tables, say.
      throw error instanceof StudioError && error.code === "UNKNOWN" ? damaged("The database cannot be emptied.", error) : error;
    }
    applyMigrations(connection, definition, 0);
    try {
      withHandle(connection, "write", populate);
    } catch (error) {
      throw error instanceof StudioError && sqliteCode(error.cause) !== null ? error : new CallerFailed(error);
    }
    assertStillOpens(connection, definition);
    assertIntact(connection);
    commit(connection);
  } catch (error) {
    rollback(connection);
    throw error;
  } finally {
    connection.close();
  }
}

export interface ReplaceOptions {
  path: string;
  definition: DatabaseDefinition;
  /** The new content: a closed database of this build's version that was checked. It stays as it is. */
  from: string;
  /** Where the old content goes, as a backup; if it is damaged, as the files it was. Must not exist. */
  aside: string;
  /** For the manifest of that backup. */
  studioId?: StudioId<"studio">;
  /** Runs while nobody else can write and before anything changes, with the old content. Not for a database that is missing or damaged. */
  before: (read: <T>(work: (handle: ReadHandle) => T) => T) => Promise<void>;
  lockTimeoutMs?: number;
  driver?: SqlDriver;
}

/**
 * Puts other content into a database, in one step for whoever uses it. One that
 * works gets it in a transaction, as SQLite would mix up a new file with the old
 * one's journal, and processes that have it open go on. Only a file that is
 * missing or damaged gets another in its place.
 */
export async function replaceDatabase(options: ReplaceOptions): Promise<"nothing" | "backup" | "damagedFiles"> {
  const { path, definition, from, aside, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS, driver = nodeSqliteDriver } = options;
  assertDatabasePath(from);
  assertDatabasePath(aside);
  assertSafeFor(definition, probeStorage(driver));
  for (const target of [aside, manifestPath(aside)]) await assertFreeTarget(target);
  const deadline = Date.now() + lockTimeoutMs;
  /** Whether the old content was sound, and is replaced now. */
  const inPlace = async () => {
    try {
      const state = databaseFileState(path);
      if (state === "present") await replaceInPlace(options, driver, deadline);
      return state === "present";
    } catch (error) {
      if (error instanceof CallerFailed) throw error.cause;
      if (!isDamage(error)) throw error;
      return false;
    }
  };
  if (await inPlace()) return "backup";
  return whileReplacing(driver, path, deadline, async () => {
    if (await inPlace()) return "backup"; // Somebody else may have replaced it while we waited.
    const temporary = temporaryPath(path);
    try {
      await disk(copyFile(from, temporary, constants.COPYFILE_EXCL));
      const old = [];
      for (const suffix of ["", ...SIDECARS]) if (await stat(`${path}${suffix}`).then(() => true, () => false)) old.push(suffix);
      if (old.length === 0) {
        const isPublished = await disk(publishFile(temporary, path)).then(() => true, (error: unknown) => {
          if (databaseFileState(path) === "missing") throw error;
          return false; // Another process just made one.
        });
        if (isPublished) return "nothing";
        if (await inPlace()) return "backup";
        throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "The database keeps changing. Do it again.", retryable: true });
      }
      for (const suffix of old) {
        await disk(copyFile(`${path}${suffix}`, `${aside}${suffix}`, constants.COPYFILE_EXCL));
        await disk(sync(`${aside}${suffix}`));
      }
      await disk(sync(dirname(aside)));
      await disk(sync(temporary));
      // SQLite would apply an old journal to the new file. The database stays damaged until the last step.
      for (const suffix of SIDECARS) await disk(rm(`${path}${suffix}`, { force: true }));
      await disk(rename(temporary, path));
      await sync(dirname(path)).catch((cause: unknown) => {
        throw new StudioError("UNKNOWN", {}, { message: "The database was replaced, but it is not certain that the new one is on the disk.", cause });
      });
      return "damagedFiles";
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  });
}

async function replaceInPlace({ path, definition, from, aside, studioId, before }: ReplaceOptions, driver: SqlDriver, deadline: number): Promise<void> {
  const connection = await lockForMigration(driver, path, deadline, (candidate) => { inspectHistory(candidate, definition); });
  try {
    rollback(connection); // SQLite attaches nothing within a transaction.
    connection.run("ATTACH ? AS incoming", from);
    await untilFree(deadline, () => connection.exec("BEGIN IMMEDIATE"));
    inspectHistory(connection, definition);
    const objects = connection.all<{ type: string; name: string; sql: string }>("SELECT type, name, sql FROM incoming.sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'");
    // Its content is in tables of its own, which SQLite lets nobody else write.
    if (objects.some(({ sql }) => /^CREATE VIRTUAL/i.test(sql))) throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "storage.replaceVirtualTable" });
    try {
      await before((work) => withHandle(connection, "read", work));
    } catch (error) {
      throw error instanceof StudioError && sqliteCode(error.cause) !== null ? error : new CallerFailed(error);
    }
    await copyLocked(driver, path, definition, aside, studioId);
    dropAll(connection);
    const tables = objects.filter(({ type }) => type === "table");
    for (const { name, sql } of tables) {
      connection.exec(sql);
      connection.run(`INSERT INTO main.${quoted(name)} SELECT * FROM incoming.${quoted(name)}`);
    }
    // Last, so that no trigger fires for rows that are only copied.
    for (const { type, sql } of objects) if (type !== "table") connection.exec(sql);
    connection.exec(`PRAGMA user_version = ${latestVersion(definition)}`);
    assertStillOpens(connection, definition);
    assertIntact(connection);
    commit(connection);
  } catch (error) {
    rollback(connection);
    throw error;
  } finally {
    connection.close();
  }
}
