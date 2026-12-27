// Opening a database and working in it. Nothing is assumed: every setting is
// read back, because SQLite ignores a setting it cannot honour without an error.

import { statSync, type Stats } from "node:fs";
import { isAbsolute } from "node:path";
import semver from "semver";
import { StudioError, invalid } from "#protocol/errors.ts";
import { assertSupportedPlatform } from "#protocol/fs-path.ts";
import { type DatabaseDefinition, assertStillOpens, inspectHistory, latestVersion, newerThanBuild, readUserVersion } from "#storage/definition.ts";
import { nodeSqliteDriver, type SqlConnection, type SqlDriver, type SqlRow, type SqlValue } from "#storage/driver.ts";
import { damaged, isBusy, isStorageFull, sqliteCode } from "#storage/errors.ts";
import { assertHandleStatement } from "#storage/sql-script.ts";

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;
/** The oldest SQLite these modules were tested with. An authoritative database needs more: see `assertSafeFor`. */
const MINIMUM_SQLITE = "3.50.4";

const unsupported = (capability: string, message?: string) => new StudioError("UNSUPPORTED_CAPABILITY", { capability }, { message });

function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new StudioError("SOURCE_UNAVAILABLE", { reason: "unreachable" }, { cause: error });
  }
}

/** Relative paths depend on the working directory, and `file:` or `:memory:` mean something else to SQLite. */
export function assertDatabasePath(path: string): void {
  assertSupportedPlatform();
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw invalid([{ pointer: "", rule: "path.notAbsolute" }], "DatabasePath");
}

export const SIDECARS = ["-journal", "-wal", "-shm"] as const;

/**
 * Whether the file has content. A `-wal` beside a missing or empty database holds
 * commits that SQLite would delete on opening, so that is damage, not a new database.
 */
export function databaseFileState(path: string): "missing" | "empty" | "present" {
  assertDatabasePath(path);
  // Sidecars first: a database being created by another process gets its file before them.
  const hasJournal = statOrNull(`${path}-journal`) !== null;
  const hasWal = (statOrNull(`${path}-wal`)?.size ?? 0) > 0;
  const file = statOrNull(path);
  if (file && !file.isFile()) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "unreachable" });
  if (file && file.size > 0) return "present";
  if (hasWal || (hasJournal && !file)) throw damaged("The database file is missing or empty, but its journal is still there.");
  return file ? "empty" : "missing";
}

export interface StorageRuntime {
  sqliteVersion: string;
  /**
   * SQLite before 3.51.3 can, very rarely, corrupt a WAL database when two
   * connections write and checkpoint at the same instant (fixed also in 3.44.6
   * and 3.50.7; sqlite.org/wal.html, section 11). Node 22.22.3 is free of it;
   * higher Node versions need not be: 23 and 24.0 to 24.14 have it.
   */
  walResetBug: boolean;
}

export function hasWalResetBug(sqliteVersion: string): boolean {
  return !semver.satisfies(sqliteVersion, ">=3.51.3 || ~3.50.7 || ~3.44.6");
}

function runtimeOf(connection: SqlConnection): StorageRuntime {
  const { version } = connection.get<{ version: string }>("SELECT sqlite_version() AS version")!;
  if (semver.valid(version) === null || semver.lt(version, MINIMUM_SQLITE)) throw unsupported("storage.sqliteVersion", "This build's SQLite is too old.");
  if (!connection.get("SELECT 1 FROM pragma_module_list WHERE name = 'fts5'")) throw unsupported("storage.fts5", "This build's SQLite has no full-text search.");
  return { sqliteVersion: version, walResetBug: hasWalResetBug(version) };
}

/**
 * What cannot be computed again is not entrusted to an SQLite that can corrupt
 * it. The Node version does not decide: some that satisfy `engines` have the bug.
 */
export function assertSafeFor(definition: DatabaseDefinition, runtime: StorageRuntime): void {
  if (definition.authority === "authoritative" && runtime.walResetBug) {
    throw unsupported("sqlite.walReset", "This Node's SQLite can corrupt a database in rare cases. Use a Node with SQLite 3.51.3 or later, such as Node 22.22.3.");
  }
}

/** Whether this Node can run Studio storage at all; opens no file. */
export function probeStorage(driver: SqlDriver = nodeSqliteDriver): StorageRuntime {
  const connection = driver.open(":memory:", { readOnly: false, busyTimeoutMs: 0 });
  try {
    return runtimeOf(connection);
  } finally {
    connection.close();
  }
}

function setting(connection: SqlConnection, name: string): SqlValue {
  return Object.values(connection.get(`PRAGMA ${name}`)!)[0];
}

export function setForeignKeys(connection: SqlConnection, on: boolean): void {
  connection.exec(`PRAGMA foreign_keys = ${on ? "ON" : "OFF"}`);
  if (setting(connection, "foreign_keys") !== (on ? 1 : 0)) throw unsupported("storage.foreignKeys");
}

export function assertNoOrphans(connection: SqlConnection): void {
  if (connection.get("PRAGMA foreign_key_check")) throw damaged("The database has rows whose foreign key points nowhere.");
}

function setQueryOnly(connection: SqlConnection, on: boolean): void {
  connection.exec(`PRAGMA query_only = ${on ? "ON" : "OFF"}`);
  if (setting(connection, "query_only") !== (on ? 1 : 0)) throw unsupported("storage.queryOnly");
}

/** Opens a file and checks what it needs, writing nothing: the file may turn out not to be ours. */
export function openConnection(driver: SqlDriver, path: string, options: { readOnly: boolean; busyTimeoutMs: number }): SqlConnection {
  const { busyTimeoutMs } = options;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 0x7fffffff) throw invalid([{ pointer: "/busyTimeoutMs", rule: "storage.busyTimeout" }], "DatabaseOptions");
  const connection = driver.open(path, options);
  try {
    runtimeOf(connection);
    setForeignKeys(connection, true);
    if (setting(connection, "busy_timeout") !== busyTimeoutMs) throw unsupported("storage.busyTimeout");
    // REPLACE deletes the old row without firing its delete triggers unless this is on.
    connection.exec("PRAGMA recursive_triggers = ON");
    if (setting(connection, "recursive_triggers") !== 1) throw unsupported("storage.recursiveTriggers");
    // Deleted rows are overwritten in the file, not only forgotten.
    connection.exec("PRAGMA secure_delete = ON");
    if (setting(connection, "secure_delete") !== 1) throw unsupported("storage.secureDelete");
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

/**
 * Turns WAL on. SQLite reports a file system that cannot do it only by staying
 * in the old mode. There is no fallback: without WAL, readers and the writer
 * block each other and backups would stall both.
 */
export function enableWal(connection: SqlConnection): void {
  if (setting(connection, "journal_mode = WAL") !== "wal") {
    throw unsupported("storage.wal", "This file system does not support SQLite's WAL mode. Put the database on a local disk.");
  }
  // FULL: a commit is synced before it is reported.
  connection.exec("PRAGMA synchronous = FULL");
  if (setting(connection, "synchronous") !== 2) throw unsupported("storage.synchronous");
}

export interface ReadHandle {
  get<T = SqlRow>(sql: string, ...params: SqlValue[]): T | undefined;
  all<T = SqlRow>(sql: string, ...params: SqlValue[]): T[];
}
export interface WriteHandle extends ReadHandle {
  /** Returns the number of changed rows: a compare-and-swap must check it. */
  run(sql: string, ...params: SqlValue[]): number;
}

/**
 * Calls `work` inside the transaction that is already open, with a handle that
 * dies with it. SQLite ends a transaction by itself on some errors; a statement
 * after that would commit on its own, so each one checks first. The handle runs
 * statements about rows only: no COMMIT, no PRAGMA, no change of schema.
 */
export function withHandle<T>(connection: SqlConnection, access: "read" | "write", work: (handle: WriteHandle) => T): T {
  let open = true;
  const checked = <R>(sql: string, statement: () => R): R => {
    if (!open || !connection.inTransaction) throw new TypeError("The transaction is over");
    assertHandleStatement(sql, access);
    return statement();
  };
  try {
    const result = work({
      run: (sql, ...params) => checked(sql, () => connection.run(sql, ...params)),
      get: <R>(sql: string, ...params: SqlValue[]) => checked(sql, () => connection.get<R>(sql, ...params)),
      all: <R>(sql: string, ...params: SqlValue[]) => checked(sql, () => connection.all<R>(sql, ...params)),
    });
    if (typeof (result as { then?: unknown } | null | undefined)?.then === "function") {
      // Its second half would run after the commit. It fails on the dead handle instead.
      void Promise.resolve(result).catch(() => undefined);
      throw new TypeError("A transaction cannot wait: do network, model and file work outside it");
    }
    return result;
  } finally {
    open = false;
  }
}

/** Ends an open transaction. If even that fails, closing the connection does it, and the first error is the one to report. */
export function rollback(connection: SqlConnection): void {
  if (!connection.inTransaction) return;
  try {
    connection.exec("ROLLBACK");
  } catch {
    connection.close();
  }
}

/** COMMIT, telling "not committed" from "nobody knows". Both leave no open transaction. */
export function commit(connection: SqlConnection): void {
  if (!connection.inTransaction) throw new TypeError("The transaction is already over");
  try {
    connection.exec("COMMIT");
  } catch (error) {
    const code = sqliteCode((error as Error).cause);
    rollback(connection);
    // BUSY and CONSTRAINT are decided before anything is written. After an I/O
    // error the commit may or may not be found on the next opening.
    if (code === 5 || code === 19) throw error;
    throw new StudioError("UNKNOWN", {}, { ...(isStorageFull(error) ? { message: "The disk is full, and whether this was still written is not known. Make room, then look at it." } : {}), cause: error });
  }
}

export interface OpenDatabaseOptions {
  path: string;
  definition: DatabaseDefinition;
  readOnly?: boolean;
  busyTimeoutMs?: number;
  driver?: SqlDriver;
}

/** An open, fully migrated database. All access goes through `read` and `transaction`. */
export class StudioDatabase {
  readonly path: string;
  readonly definition: DatabaseDefinition;
  readonly #connection: SqlConnection;

  constructor(path: string, definition: DatabaseDefinition, connection: SqlConnection) {
    this.path = path;
    this.definition = definition;
    this.#connection = connection;
  }

  /** Another process may have migrated the file since it was opened. */
  #assertSameVersion(): void {
    const found = readUserVersion(this.#connection);
    if (found > latestVersion(this.definition)) throw newerThanBuild(this.definition, found);
    if (found !== latestVersion(this.definition)) throw damaged("The database changed to another version while it was open.");
  }

  #within<T>(access: "read" | "write", work: (handle: WriteHandle) => T, end: () => void): T {
    const connection = this.#connection;
    if (connection.inTransaction) throw new TypeError("Transactions do not nest");
    // IMMEDIATE takes the write lock at once.
    connection.exec(access === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      this.#assertSameVersion();
      const result = withHandle(connection, access, work);
      end();
      return result;
    } catch (error) {
      rollback(connection);
      throw error;
    }
  }

  /** Several reads of one snapshot. SQLite itself refuses to write meanwhile. */
  read<T>(work: (handle: ReadHandle) => T): T {
    if (this.#connection.inTransaction) throw new TypeError("Transactions do not nest");
    let done = false;
    try {
      setQueryOnly(this.#connection, true);
      const result = this.#within("read", work, () => rollback(this.#connection));
      done = true;
      return result;
    } finally {
      try {
        setQueryOnly(this.#connection, false);
      } catch (error) {
        // Unusable for writing now, and nobody would know why. The work's own error, if any, comes first.
        this.#connection.close();
        if (done) throw error;
      }
    }
  }

  /**
   * All of `work` or nothing. Takes the write lock at once, so what it reads
   * cannot change before it writes. Keep it short and synchronous.
   */
  transaction<T>(work: (handle: WriteHandle) => T): T {
    return this.#within("write", work, () => {
      if (this.#connection.inTransaction) assertStillOpens(this.#connection, this.definition);
      commit(this.#connection);
    });
  }

  /**
   * `transaction` for taking out many rows. SQLite would search a table without
   * a fitting index for what points at each of them; one check at the end does
   * instead, so `work` must take out whatever refers to them.
   */
  remove<T>(work: (handle: WriteHandle) => T): T {
    setForeignKeys(this.#connection, false);
    try {
      return this.#within("write", work, () => {
        assertNoOrphans(this.#connection);
        assertStillOpens(this.#connection, this.definition);
        commit(this.#connection);
      });
    } finally {
      setForeignKeys(this.#connection, true);
    }
  }

  /**
   * Writes the whole file anew and empties the journal. `secure_delete` alone
   * leaves pieces of removed rows where SQLite had moved them between pages.
   * False when another process kept it from being finished.
   */
  compact(): boolean {
    try {
      this.#connection.exec("VACUUM");
      return this.#connection.get<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)")!.busy === 0;
    } catch (error) {
      if (isBusy(error)) return false;
      throw error;
    }
  }

  close(): void {
    this.#connection.close();
  }
}

export const notCreatedYet = () => new StudioError("RECOVERY_REQUIRED", {}, { message: "The database was never fully created. Migrate it with `create`, or restore a backup." });

/** Opens an existing database of exactly this build's version. Creating and migrating are `migrateDatabase`'s job. */
export function openDatabase({ path, definition, readOnly = false, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS, driver = nodeSqliteDriver }: OpenDatabaseOptions): StudioDatabase {
  const state = databaseFileState(path);
  if (state === "missing") throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "The database does not exist." });
  if (state === "empty") throw notCreatedYet();
  const connection = openConnection(driver, path, { readOnly, busyTimeoutMs });
  try {
    assertSafeFor(definition, runtimeOf(connection));
    connection.exec("BEGIN");
    const found = inspectHistory(connection, definition);
    connection.exec("ROLLBACK");
    if (found === 0) throw notCreatedYet();
    if (found < latestVersion(definition)) {
      throw new StudioError("UNSUPPORTED_VERSION", {
        documentType: `Database:${definition.name}`, found, supported: latestVersion(definition), direction: "older",
      }, { message: "This database must be migrated before it can be used." });
    }
    if (!readOnly) enableWal(connection);
    return new StudioDatabase(path, definition, connection);
  } catch (error) {
    connection.close();
    throw error;
  }
}
