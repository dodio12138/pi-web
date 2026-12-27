// Looking into a database and leaving no trace beside it (M6-ADR-0080). Opening
// one in the ordinary way, also for reading only, makes a journal and an index
// of that, and closing it can write what the journal held into the database.
//
// Which way leaves nothing depends on what stands there. With a journal and its
// index others may be at work: SQLite then reads both with their locks and makes
// neither. Without a journal the file is all there is, and is read as it is; if
// it changed meanwhile, that was no look. A journal without its index, as after
// copying, can only be read by making one, so this is done to a copy elsewhere.

import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { StudioError } from "#protocol/errors.ts";
import { assertIntact } from "#storage/backup.ts";
import { type ReadHandle, databaseFileState, notCreatedYet, openConnection, rollback, withHandle } from "#storage/connection.ts";
import { type DatabaseDefinition, inspectHistory, latestVersion } from "#storage/definition.ts";
import { nodeSqliteDriver, type SqlDriver } from "#storage/driver.ts";
import { disk, statOrNull } from "#storage/files.ts";

const TRIES = 50;
const PAUSE_MS = 20;

const olderThanBuild = (definition: DatabaseDefinition, found: number) => new StudioError("UNSUPPORTED_VERSION", {
  documentType: `Database:${definition.name}`, found, supported: latestVersion(definition), direction: "older",
}, { message: "This database must be migrated before it can be used." });

function look<T>(driver: SqlDriver, address: string, definition: DatabaseDefinition, work: (handle: ReadHandle) => T): T {
  const connection = openConnection(driver, address, { readOnly: true, busyTimeoutMs: 0 });
  try {
    connection.exec("BEGIN");
    const found = inspectHistory(connection, definition);
    if (found === 0) throw notCreatedYet();
    assertIntact(connection);
    if (found < latestVersion(definition)) throw olderThanBuild(definition, found);
    return withHandle(connection, "read", work);
  } finally {
    rollback(connection);
    connection.close();
  }
}

/** What tells one state of the files from another. */
const standOf = async (path: string): Promise<string> => JSON.stringify(await Promise.all(["", "-wal", "-shm"].map(async (suffix) => {
  const stat = await disk(statOrNull(`${path}${suffix}`));
  // Whoever reads takes a mark in the index, which says nothing about the database.
  return stat && `${stat.ino} ${suffix === "-shm" ? "" : `${stat.size} ${stat.mtimeNs} ${stat.ctimeNs}`}`;
})));
const keepsChanging = () => new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "The database keeps changing.", retryable: true });

export interface LookOptions<T> {
  path: string;
  definition: DatabaseDefinition;
  work: (handle: ReadHandle) => T;
  driver?: SqlDriver;
}
/**
 * Checks all of a database, as SQLite can and by its foreign keys, and reads in
 * it. Null when there is none. What is wrong with it is thrown as on opening it,
 * and never because somebody was just writing.
 */
export async function lookIntoDatabase<T>({ path, definition, work, driver = nodeSqliteDriver }: LookOptions<T>): Promise<T | null> {
  const address = (how: string) => `${pathToFileURL(path).href}?${how}`;
  let failure: unknown;
  for (let tries = 0; tries < TRIES; tries += 1) {
    if (tries > 0) await delay(PAUSE_MS);
    const before = await standOf(path);
    let isAlone = true;
    let isRead = false;
    let value: T | null = null;
    try {
      if (databaseFileState(path) !== "missing") {
        const [journal, index] = [await disk(statOrNull(`${path}-wal`)), await disk(statOrNull(`${path}-shm`))];
        if (journal && index) {
          isAlone = false;
          value = look(driver, address("readonly_shm=1"), definition, work);
        } else if (journal && Number(journal.size) > 0) value = await lookAtCopy(driver, path, definition, work);
        else value = look(driver, address("immutable=1"), definition, work);
      }
      isRead = true;
    } catch (error) {
      failure = error;
      // Under SQLite's own locks what it says holds. But the last one to leave takes the journal away, also from under this.
      if (!isAlone && error instanceof StudioError && error.code !== "SOURCE_UNAVAILABLE" && error.code !== "UNKNOWN") throw error;
    }
    if (isRead && !isAlone) return value;
    if (await standOf(path) !== before) {
      failure = keepsChanging();
      continue;
    }
    if (isRead) return value;
    if (isAlone) throw failure;
  }
  throw failure;
}

/** Copies a database with its journal, as both stand at one moment, without asking for anything beside it: also from a disk that is full or can only be read. */
export async function copyAsItStands(path: string, target: string): Promise<void> {
  for (let tries = 0; tries < TRIES; tries += 1) {
    if (tries > 0) await delay(PAUSE_MS);
    const before = await standOf(path);
    for (const suffix of ["", "-wal"]) {
      await disk(rm(`${target}${suffix}`, { force: true }));
      if (await disk(statOrNull(`${path}${suffix}`))) await disk(copyFile(`${path}${suffix}`, `${target}${suffix}`));
    }
    if (await standOf(path) === before) return;
  }
  throw keepsChanging();
}

async function lookAtCopy<T>(driver: SqlDriver, path: string, definition: DatabaseDefinition, work: (handle: ReadHandle) => T): Promise<T> {
  const place = await disk(mkdtemp(join(tmpdir(), "studio-look-")));
  try {
    const copy = join(place, "copy.sqlite");
    for (const suffix of ["", "-wal"]) await disk(copyFile(`${path}${suffix}`, `${copy}${suffix}`));
    return look(driver, copy, definition, work);
  } finally {
    await rm(place, { recursive: true, force: true }).catch(() => {});
  }
}
