// A database of a Studio that is the only copy of what it holds, so nothing here
// drops it or takes a damaged one for an empty one.
//
// It may be older than it looks: a backup that somebody put back. What must not
// come back stands in a log outside of it, and before anybody reads or changes
// the database, it is brought in line with that log (M3-ADR-0039). Which log
// that is, and what being in line means, is said by whoever keeps the database.

import { StudioError } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { type ReadHandle, type StudioDatabase, type WriteHandle, openDatabase } from "#storage/connection.ts";
import type { DatabaseDefinition } from "#storage/definition.ts";
import { isStorageFull } from "#storage/errors.ts";
import { ensureDirectory, fileError, publishFile, removeDatabaseFiles, removeTemporaries, temporaryPath } from "#storage/files.ts";
import { migrateDatabase } from "#storage/migrate.ts";

export const DATABASE_DIRECTORY = ".studio/db";
/** How often another process may be faster before this one gives up. */
export const ATTEMPTS = 10;

/** What there is to do before the database and its log say the same. */
export interface Differences {
  /** The database holds what the log says is gone. */
  toSettle: boolean;
  /** Of that, something was deleted, so its bytes have to go, too. */
  toErase: boolean;
}

export interface Keeping<Log, Found extends Differences> {
  definition: DatabaseDefinition;
  /** Below the Studio's root. */
  file: string;
  /** The command that upgrades it. */
  upgradeCommand: string;
  /** Says that other processes keep changing it. */
  busyMessage: string;
  /** Throws when it is lost: a database without one is never taken for one of which nothing was deleted. */
  readLog(studioRoot: string): Promise<Log>;
  /** Begins the log if there is none. */
  beginLog(studioRoot: string): Promise<void>;
  /** Where the database and the log differ; null when they are in line. */
  differences(handle: ReadHandle, log: Log): Found | null;
  /** Takes out of the database what the log says is gone. */
  settle(db: StudioDatabase, log: Log): void;
  /** Writes into the log what only the database says. */
  completeLog?(studioRoot: string, found: Found): Promise<void>;
}

const isMissing = (error: unknown) => error instanceof StudioError && error.code === "SOURCE_UNAVAILABLE" && (error as StudioError<"SOURCE_UNAVAILABLE">).details.reason === "missingContent";

/** For what failed after the change itself was made. */
export const unfinished = (message: string) => (cause?: unknown) => new StudioError("UNKNOWN", {}, { message: `${isStorageFull(cause) ? "The disk is full. " : ""}${message} Do the same again.`, retryable: true, cause });
const notErased = unfinished("It is deleted, and nothing of it can be read or restored here. But its bytes may still be in the database's files, because of a failure or because another process is using them.");

export type KeptDatabase<Log, Found extends Differences> = ReturnType<typeof keptDatabase<Log, Found>>;

export function keptDatabase<Log, Found extends Differences>(keeping: Keeping<Log, Found>) {
  const { definition, file, upgradeCommand, busyMessage, readLog, beginLog, differences, settle, completeLog } = keeping;

  /** Says which database it is that is damaged or of another version. */
  function named(error: unknown): unknown {
    if (!(error instanceof StudioError) || !["INTEGRITY_FAILED", "UNSUPPORTED_VERSION", "RECOVERY_REQUIRED"].includes(error.code)) return error;
    // It gets its name when it is complete, so an empty one was not left by an interruption.
    const message = error.code === "RECOVERY_REQUIRED" ? "The database is empty, which it never was. Restore a backup."
      : (error as StudioError<"UNSUPPORTED_VERSION">).details.direction === "older" ? `An older build wrote this database. Upgrade it with: ${upgradeCommand}` : error.message;
    return new StudioError(error.code, error.details, { message: `${file}: ${message}`, cause: error });
  }

  /** Its errors say which database they are about. */
  function inDatabase<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      throw named(error);
    }
  }

  /** Opens it, or gives null when there is none. */
  function openIfThere(path: string, as = definition): StudioDatabase | null {
    try {
      return openDatabase({ path, definition: as });
    } catch (error) {
      if (isMissing(error)) return null;
      throw named(error);
    }
  }

  const pathIn = async (studioRoot: string) => (await resolveInsideRoot(studioRoot, file)).absolutePath;

  /** Makes it under another name first: whoever finds it finds all of it. */
  async function create(path: string): Promise<void> {
    const temporary = temporaryPath(path);
    try {
      await migrateDatabase({ path: temporary, definition, create: true });
      await publishFile(temporary, path);
    } catch (error) {
      // Another process was faster, and its database is as good.
      if (!(error instanceof StudioError && error.code === "INVALID_SCHEMA" && (error as StudioError<"INVALID_SCHEMA">).details.issues[0].rule === "file.exists")) throw fileError(error);
    } finally {
      await removeDatabaseFiles(temporary).catch(() => {});
    }
  }

  interface Opened { db: StudioDatabase; log: Log }

  /** Opens it with the log beside it, or gives null when there is none. */
  async function open(studioRoot: string): Promise<Opened | null> {
    const { absolutePath, type } = await resolveInsideRoot(studioRoot, file);
    // The log first: when that is damaged, the database is not even opened.
    const known = type === "file" ? await readLog(studioRoot) : null;
    const db = openIfThere(absolutePath);
    return db && { db, log: known ?? await readLog(studioRoot) };
  }

  /** Runs `work` in a transaction that begins with the database and the log in line. */
  async function inLine<T>(studioRoot: string, { db, log: known }: Opened, access: "read" | "transaction", work: (handle: WriteHandle, log: Log) => T): Promise<{ value: T; log: Log }> {
    let log = known;
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const done = inDatabase(() => db[access]((handle): { value: T } | { found: Found } => {
        const found = differences(handle, log);
        return found === null ? { value: work(handle as WriteHandle, log) } : { found };
      }));
      if (!("found" in done)) return { value: done.value, log };
      // A command was stopped, another process is just at it, or somebody put an older database back.
      const { found } = done;
      if (found.toSettle) inDatabase(() => settle(db, log));
      if (found.toErase) inDatabase(() => db.compact());
      await completeLog?.(studioRoot, found);
      log = await readLog(studioRoot);
    }
    throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: busyMessage, retryable: true });
  }

  /** Reads in one transaction. Null when there is no database: reading makes none. */
  async function read<T>(studioRoot: string, work: (handle: ReadHandle, log: Log) => T): Promise<T | null> {
    const opened = await open(studioRoot);
    if (!opened) return null;
    try {
      return (await inLine(studioRoot, opened, "read", work)).value;
    } finally {
      opened.db.close();
    }
  }

  /** Changes it in one transaction, all or nothing, and makes it before the first change. `after` runs when that is done, with the log that `work` saw. */
  async function change<T>(studioRoot: string, work: (handle: WriteHandle, log: Log) => T, after?: (db: StudioDatabase, log: Log) => Promise<void>): Promise<T> {
    let opened = await open(studioRoot);
    if (!opened) {
      await ensureDirectory(studioRoot, DATABASE_DIRECTORY);
      // First: a database without the log is one whose log was lost.
      await beginLog(studioRoot);
      const path = await pathIn(studioRoot);
      await create(path);
      opened = { db: openDatabase({ path, definition }), log: await readLog(studioRoot) };
    }
    const { db } = opened;
    try {
      const { value, log } = await inLine(studioRoot, opened, "transaction", work);
      await after?.(db, log);
      return value;
    } finally {
      db.close();
    }
  }

  /** Leaves nothing of what was deleted in the database's files. */
  async function erase(studioRoot: string): Promise<void> {
    const path = await pathIn(studioRoot);
    let isErased = false;
    try {
      const db = openIfThere(path);
      if (!db) return;
      try {
        settle(db, await readLog(studioRoot));
        isErased = db.compact();
      } finally {
        db.close();
      }
      // Of a restoring that was killed. None can be at work here: it needs a database that is missing or damaged.
      await removeTemporaries(path);
    } catch (error) {
      throw notErased(error);
    }
    if (!isErased) throw notErased();
  }

  return { ...keeping, inDatabase, openIfThere, pathIn, read, change, erase };
}
