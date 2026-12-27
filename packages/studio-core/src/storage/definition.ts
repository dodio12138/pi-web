// What a Studio database is: its identity, whether it can be rebuilt, and the
// numbered migrations that made it. Every database keeps its own history, so an
// opened file can be checked against the build that opens it.

import { canonicalBytes } from "#protocol/canonical.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { digestOf } from "#protocol/sha256.ts";
import { type SqlConnection, nodeSqliteDriver } from "#storage/driver.ts";
import { damaged, sqliteCode } from "#storage/errors.ts";
import { migrationSqlProblem } from "#storage/sql-script.ts";

export interface Migration {
  version: number;
  name: string;
  /** Plain SQL, so that the checksum covers everything the migration does. */
  sql: string;
}

export interface DatabaseDefinition {
  /** Lower camel case, for messages and backup names. */
  readonly name: string;
  /** SQLite's `application_id`: tells one kind of database from another, and from a file that is not ours. */
  readonly applicationId: number;
  /** `rebuildable`: derived data, may be dropped. `authoritative`: the only copy, backed up before any migration. */
  readonly authority: "rebuildable" | "authoritative";
  readonly migrations: readonly Readonly<Migration>[];
}

export function defineDatabase(definition: DatabaseDefinition): DatabaseDefinition {
  const issues: { pointer: string; rule: string }[] = [];
  if (!/^[a-z][A-Za-z0-9]{0,31}$/.test(definition.name)) issues.push({ pointer: "/name", rule: "database.name" });
  if (!Number.isInteger(definition.applicationId) || definition.applicationId < 1 || definition.applicationId > 0x7fffffff) {
    issues.push({ pointer: "/applicationId", rule: "database.applicationId" });
  }
  if (definition.migrations.length === 0) issues.push({ pointer: "/migrations", rule: "migration.none" });
  definition.migrations.forEach((migration, index) => {
    const pointer = `/migrations/${index}`;
    // 1, 2, 3, …: a gap or a repeat means two branches numbered the same step.
    if (migration.version !== index + 1) issues.push({ pointer, rule: "migration.notConsecutive" });
    const problem = migrationSqlProblem(migration.sql);
    if (problem) issues.push({ pointer, rule: problem });
  });
  if (issues.length > 0) throw invalid(issues, "DatabaseDefinition");
  return Object.freeze({ ...definition, migrations: Object.freeze(definition.migrations.map((migration) => Object.freeze({ ...migration }))) });
}

export const latestVersion = (definition: DatabaseDefinition): number => definition.migrations.length;

export function migrationChecksum({ version, name, sql }: Migration): string {
  return digestOf(canonicalBytes({ version, name, sql }));
}

/** A definition is frozen, so its checksums are computed once. */
const checksums = new WeakMap<DatabaseDefinition, string[]>();
function checksumsOf(definition: DatabaseDefinition): string[] {
  const known = checksums.get(definition) ?? definition.migrations.map(migrationChecksum);
  if (Object.isFrozen(definition)) checksums.set(definition, known);
  return known;
}

export const HISTORY_TABLE = "studio_migrations";
export const CREATE_HISTORY = `CREATE TABLE ${HISTORY_TABLE} (
  version INTEGER PRIMARY KEY CHECK (version >= 1), name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL
) STRICT`;

export const documentType = (definition: DatabaseDefinition) => `Database:${definition.name}`;

export function newerThanBuild(definition: DatabaseDefinition, found: number): StudioError {
  return new StudioError("UNSUPPORTED_VERSION", {
    documentType: documentType(definition), found, supported: latestVersion(definition), direction: "newer",
  }, { message: "This database was written by a newer build. Update Studio, or restore a backup." });
}

export function readUserVersion(connection: SqlConnection): number {
  return connection.get<{ user_version: number }>("PRAGMA user_version")!.user_version;
}

export function assertApplication(connection: SqlConnection, definition: DatabaseDefinition): void {
  const { application_id: found } = connection.get<{ application_id: number }>("PRAGMA application_id")!;
  if (found !== definition.applicationId) throw invalid([{ pointer: "", rule: "database.wrongApplication" }], documentType(definition));
}

/** SQLite puts quotes around a table's name when it is renamed, which another version of it may do in another way. */
const schemaIn = (connection: SqlConnection): string => JSON.stringify(connection.all<{ sql: string | null }>("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").map((row) => ({ ...row, sql: row.sql?.replaceAll('"', "") ?? null })));
/** By the migrations, which are frozen; each version once. */
const schemas = new WeakMap<DatabaseDefinition["migrations"], Map<number, string>>();
/** All that a database of this version holds in tables, indexes, triggers and views, as its migrations make it. */
export function schemaOf(definition: DatabaseDefinition, version: number): string {
  const known = schemas.get(definition.migrations) ?? new Map<number, string>();
  const made = known.get(version);
  if (made !== undefined) return made;
  const connection = nodeSqliteDriver.open(":memory:", { readOnly: false, busyTimeoutMs: 0 });
  try {
    connection.exec(CREATE_HISTORY);
    for (const { sql } of definition.migrations.slice(0, version)) connection.exec(sql);
    const schema = schemaIn(connection);
    if (Object.isFrozen(definition.migrations)) schemas.set(definition.migrations, known.set(version, schema));
    return schema;
  } finally {
    connection.close();
  }
}

/**
 * The version of an open database, 0 for one without any content. Throws for a
 * file of another kind, a newer database, and a history that differs from this
 * build's. Checksums only say which migrations it claims, so what is there is
 * compared, too: a trigger that somebody added would act for the person. Call it inside a transaction, or another process may migrate between
 * two of its reads.
 */
export function inspectHistory(connection: SqlConnection, definition: DatabaseDefinition): number {
  const userVersion = readUserVersion(connection);
  const { objects } = connection.get<{ objects: number }>("SELECT count(*) AS objects FROM sqlite_schema")!;
  const { application_id: applicationId } = connection.get<{ application_id: number }>("PRAGMA application_id")!;
  if (applicationId === 0 && userVersion === 0 && objects === 0) return 0;
  assertApplication(connection, definition);
  if (!connection.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", HISTORY_TABLE)) throw damaged("The database has no migration history.");
  const history = connection.all<{ version: number; name: string; checksum: string }>(`SELECT version, name, checksum FROM ${HISTORY_TABLE} ORDER BY version`);
  const found = history.at(-1)?.version ?? 0;
  if (Math.max(found, userVersion) > latestVersion(definition)) throw newerThanBuild(definition, Math.max(found, userVersion));
  if (found === 0 || found !== userVersion || history.length !== found) throw damaged("The database's migration history is incomplete.");
  const expected = checksumsOf(definition);
  if (history.some((row, index) => row.checksum !== expected[index])) {
    throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" }, { message: "A migration that was already applied has changed since." });
  }
  if (schemaIn(connection) !== schemaOf(definition, found)) throw damaged("The database holds tables, indexes, triggers or views that Studio did not make, or lacks some of its own.");
  return found;
}

/**
 * The check an opening would make, made before a commit: whatever a transaction
 * did, it may not leave a database that this build then refuses.
 */
export function assertStillOpens(connection: SqlConnection, definition: DatabaseDefinition): void {
  let cause: unknown;
  try {
    if (inspectHistory(connection, definition) === latestVersion(definition)) return;
  } catch (error) {
    // A lock, lack of space or real damage keeps its own code.
    if (error instanceof StudioError && sqliteCode(error.cause) !== null) throw error;
    cause = error;
  }
  throw invalid([{ pointer: "", rule: "database.historyChanged" }], documentType(definition), cause);
}
