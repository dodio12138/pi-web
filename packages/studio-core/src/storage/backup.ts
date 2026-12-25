// Backups are one closed file plus a manifest. SQLite pages carry no checksum,
// so `integrity_check` passes when a byte of stored text has changed: the
// manifest's digest is what catches that.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { canonicalize } from "#protocol/canonical.ts";
import { decodeJson } from "#protocol/decode.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { StudioIdSchema, type StudioId } from "#protocol/ids.ts";
import { BlobDigestSchema, SchemaVersionSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { assessSchemaVersion, SCHEMA_VERSION } from "#protocol/version.ts";
import { DEFAULT_BUSY_TIMEOUT_MS, assertDatabasePath, assertNoOrphans, databaseFileState, notCreatedYet, openConnection } from "#storage/connection.ts";
import { type DatabaseDefinition, inspectHistory } from "#storage/definition.ts";
import { nodeSqliteDriver, type SqlConnection, type SqlDriver } from "#storage/driver.ts";
import { damaged } from "#storage/errors.ts";
import { assertFreeTarget, fileError, publishFile, removeDatabaseFiles, temporaryPath } from "#storage/files.ts";

const BackupManifestSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  database: Type.String({ minLength: 1, maxLength: 32 }),
  databaseVersion: Type.Integer({ minimum: 1 }),
  sizeBytes: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  digest: BlobDigestSchema,
  /** The Studio it belongs to, when whoever made it said so. */
  studioId: Type.Optional(StudioIdSchema),
});
export type BackupManifest = Static<typeof BackupManifestSchema>;
const manifestValidator = Compile(BackupManifestSchema);
const MAX_MANIFEST_BYTES = 4096;

export const manifestPath = (backupPath: string) => `${backupPath}.manifest.json`;

export function assertIntact(connection: SqlConnection): void {
  const problems = connection.all<{ integrity_check: string }>("PRAGMA integrity_check(1)");
  if (problems.length !== 1 || problems[0].integrity_check !== "ok") throw damaged("The database failed SQLite's integrity check.");
  assertNoOrphans(connection);
}

async function digestFile(path: string): Promise<{ digest: string; sizeBytes: number }> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    sizeBytes += chunk.length;
  }
  return { digest: `sha256:${hash.digest("hex")}`, sizeBytes };
}

/** Checks a closed copy's content and returns its version. */
function verifyCopy(driver: SqlDriver, path: string, definition: DatabaseDefinition): number {
  const connection = openConnection(driver, path, { readOnly: true, busyTimeoutMs: 0 });
  try {
    const version = inspectHistory(connection, definition);
    if (version === 0) throw damaged("The backup has no content.");
    assertIntact(connection);
    return version;
  } finally {
    connection.close();
  }
}

/** Copies an open database to `target`, which must not exist, and verifies the copy before it gets its name. */
export async function copyDatabase(driver: SqlDriver, source: SqlConnection, definition: DatabaseDefinition, target: string, studioId?: StudioId<"studio">): Promise<BackupManifest> {
  assertDatabasePath(target);
  await assertFreeTarget(target);
  await assertFreeTarget(manifestPath(target));
  const temporary = temporaryPath(target);
  const temporaryManifest = temporaryPath(manifestPath(target));
  try {
    // Create it ourselves, so SQLite never follows a link somebody put there.
    await (await open(temporary, "wx", 0o600)).close();
    await driver.backup(source, temporary);
    // The copy is in WAL mode like its source. Leaving it makes the one file complete by itself.
    const copy = driver.open(temporary, { readOnly: false, busyTimeoutMs: 0 });
    try {
      if (Object.values(copy.get("PRAGMA journal_mode = DELETE")!)[0] !== "delete") throw damaged("The backup could not be closed.");
    } finally {
      copy.close();
    }
    const databaseVersion = verifyCopy(driver, temporary, definition);
    const manifest = { schemaVersion: 1, database: definition.name, databaseVersion, ...(await digestFile(temporary)), ...(studioId === undefined ? {} : { studioId }) } as BackupManifest;
    await writeFile(temporaryManifest, `${canonicalize(manifest)}\n`, { flag: "wx", mode: 0o600 });
    // The manifest goes last: a backup without one is not finished, and restoring refuses it.
    await publishFile(temporary, target);
    await publishFile(temporaryManifest, manifestPath(target));
    return manifest;
  } catch (error) {
    throw fileError(error);
  } finally {
    // A leftover is no reason to call failed what was done.
    await removeDatabaseFiles(temporary).catch(() => {});
    await rm(temporaryManifest, { force: true }).catch(() => {});
  }
}

export interface BackupOptions {
  path: string;
  definition: DatabaseDefinition;
  target: string;
  /** Goes into the manifest, for `restoreDatabase` to compare. */
  studioId?: StudioId<"studio">;
  busyTimeoutMs?: number;
  driver?: SqlDriver;
}

/** Backs up a database while other processes keep using it. */
export async function backupDatabase({ path, definition, target, studioId, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS, driver = nodeSqliteDriver }: BackupOptions): Promise<BackupManifest> {
  const state = databaseFileState(path);
  if (state === "missing") throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" });
  if (state === "empty") throw notCreatedYet();
  const source = openConnection(driver, path, { readOnly: false, busyTimeoutMs });
  try {
    source.exec("BEGIN");
    if (inspectHistory(source, definition) === 0) throw notCreatedYet();
    source.exec("ROLLBACK");
    return await copyDatabase(driver, source, definition, target, studioId);
  } finally {
    source.close();
  }
}

async function readManifest(backupPath: string, definition: DatabaseDefinition): Promise<BackupManifest> {
  let bytes: Uint8Array;
  try {
    const { size } = await stat(manifestPath(backupPath));
    if (size > MAX_MANIFEST_BYTES) throw invalid([{ pointer: "", rule: "input.tooLarge" }], "BackupManifest");
    bytes = await readFile(manifestPath(backupPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw fileError(error);
    throw new StudioError("SOURCE_INCOMPLETE", { reason: "metadata" }, { message: "The backup has no manifest, so it was never finished.", cause: error });
  }
  const value = decodeJson(bytes) as { schemaVersion?: unknown } | null;
  const found = value?.schemaVersion;
  if (assessSchemaVersion(found) === "newer") {
    throw new StudioError("UNSUPPORTED_VERSION", { documentType: "BackupManifest", found: found as number, supported: SCHEMA_VERSION, direction: "newer" });
  }
  if (!manifestValidator.Check(value)) throw invalid([{ pointer: "", rule: "backup.manifest" }], "BackupManifest");
  if (value.database !== definition.name) throw invalid([{ pointer: "/database", rule: "database.wrongApplication" }], "BackupManifest");
  return value;
}

export interface RestoreOptions {
  backup: string;
  definition: DatabaseDefinition;
  /** Must not exist: a restore never replaces a database. */
  target: string;
  /** Refuses a backup of another Studio, or one that does not say whose it is. */
  studioId?: StudioId<"studio">;
  driver?: SqlDriver;
}

/**
 * Copies a backup to a new place, checking the copy rather than the original so
 * that what was checked is what is used. An older version is restored as it is;
 * `migrateDatabase` brings it forward.
 */
export async function restoreDatabase({ backup, definition, target, studioId, driver = nodeSqliteDriver }: RestoreOptions): Promise<BackupManifest> {
  assertDatabasePath(backup);
  assertDatabasePath(target);
  await assertFreeTarget(target);
  const manifest = await readManifest(backup, definition);
  if (studioId !== undefined && manifest.studioId !== studioId) {
    throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This backup belongs to another Studio, or does not say to which." });
  }
  const temporary = temporaryPath(target);
  try {
    await copyFile(backup, temporary);
    await chmod(temporary, 0o600); // The backup may be kept read-only; the database must not be.
    const { digest, sizeBytes } = await digestFile(temporary);
    if (digest !== manifest.digest || sizeBytes !== manifest.sizeBytes) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" });
    if (verifyCopy(driver, temporary, definition) !== manifest.databaseVersion) throw damaged("The backup's version differs from its manifest.");
    await assertFreeTarget(target);
    await publishFile(temporary, target);
    return manifest;
  } catch (error) {
    throw fileError(error);
  } finally {
    // A leftover is no reason to call failed what was done.
    await removeDatabaseFiles(temporary).catch(() => {});
  }
}
