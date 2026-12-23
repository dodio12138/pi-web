// Creating, migrating and rebuilding databases. All of it happens in one write
// transaction, so another process sees the old database or the new one, and a
// crash or a failing step leaves the old one.

import { mkdir, open, rename, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StudioError, invalid } from "#protocol/errors.ts";
import { type BackupManifest, assertIntact, assertNoOrphans, copyDatabase } from "#storage/backup.ts";
import { SIDECARS, type WriteHandle, assertDatabasePath, assertSafeFor, commit, databaseFileState, enableWal, notCreatedYet, openConnection, probeStorage, rollback, setForeignKeys, withHandle } from "#storage/connection.ts";
import { CREATE_HISTORY, type DatabaseDefinition, HISTORY_TABLE, assertApplication, assertStillOpens, documentType, inspectHistory, latestVersion, migrationChecksum } from "#storage/definition.ts";
import { nodeSqliteDriver, type SqlConnection, type SqlDriver } from "#storage/driver.ts";
import { damaged, isBusy, sqliteCode } from "#storage/errors.ts";
import { fileError } from "#storage/files.ts";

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
  path, definition, create = false, backupDirectory, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS, driver = nodeSqliteDriver,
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
      backup = await backUpBefore(driver, path, definition, from, backupDirectory);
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

async function backUpBefore(driver: SqlDriver, path: string, definition: DatabaseDefinition, from: number, directory: string) {
  assertDatabasePath(directory);
  await mkdir(directory, { recursive: true }).catch((error: unknown) => { throw fileError(error); });
  const target = join(directory, `${definition.name}-v${from}-${randomUUID()}.sqlite`);
  const source = openConnection(driver, path, { readOnly: false, busyTimeoutMs: STEP_BUSY_TIMEOUT_MS });
  try {
    return { path: target, manifest: await copyDatabase(driver, source, definition, target) };
  } finally {
    source.close();
  }
}

/** Drops everything in the database. Dropping a virtual table takes its shadow tables with it. */
function dropAll(connection: SqlConnection): void {
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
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
  const isDamage = (error: unknown) => error instanceof StudioError && error.code === "INTEGRITY_FAILED";
  try {
    await inPlace();
    return { quarantined: null };
  } catch (error) {
    if (error instanceof PopulateFailed) throw error.cause;
    if (!isDamage(error)) throw error;
  }
  // One process at a time may replace the file. SQLite's own lock is freed when its holder dies.
  const lock = await untilFree(deadline, () => driver.open(`${path}.rebuild-lock`, { readOnly: false, busyTimeoutMs: STEP_BUSY_TIMEOUT_MS }));
  try {
    await untilFree(deadline, () => lock.exec("BEGIN EXCLUSIVE"));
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
  } catch (error) {
    throw error instanceof PopulateFailed ? error.cause : error;
  } finally {
    lock.close();
  }
}

/** The caller's own failure, whatever its code: no reason to call the file damaged. */
class PopulateFailed extends Error {
  constructor(cause: unknown) {
    super("populate failed", { cause });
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
      throw error instanceof StudioError && sqliteCode(error.cause) !== null ? error : new PopulateFailed(error);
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
