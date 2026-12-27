// Backing up a Studio's authoritative database, putting a backup back and
// upgrading it (M3-ADR-0039). Old copies go to places outside `.studio/` that
// the person names. They still hold what is deleted later, and no command here
// changes them.

import { basename, dirname, join, resolve, sep } from "node:path";
import { StudioError, invalid } from "#protocol/errors.ts";
import { resolveInsideRoot, type ResolvedPath } from "#protocol/fs-path.ts";
import type { StudioId } from "#protocol/ids.ts";
import { type BackupManifest, backupDatabase, restoreDatabase } from "#storage/backup.ts";
import { type ReadHandle, type WriteHandle, openDatabase } from "#storage/connection.ts";
import type { DatabaseDefinition } from "#storage/definition.ts";
import { alreadyThere, removeDatabaseFiles, temporaryPath } from "#storage/files.ts";
import type { Differences, KeptDatabase } from "#storage/kept-database.ts";
import { migrateDatabase, replaceDatabase } from "#storage/migrate.ts";

/** A path that a person named. Links in its directories are resolved, and a link in its own place is refused. */
async function named(path: string): Promise<ResolvedPath> {
  const absolute = resolve(path);
  return resolveInsideRoot(dirname(absolute), basename(absolute)).catch((error: unknown) => {
    if (!(error instanceof StudioError) || error.code !== "NOT_FOUND_OR_DENIED") throw error;
    throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "The directory of this path is not there, or cannot be read.", cause: error });
  });
}

/** What is deleted later has to be gone from every file below `.studio/`, so no old copy may lie there. */
async function outside(studioRoot: string, { absolutePath }: ResolvedPath): Promise<string> {
  const own = (await resolveInsideRoot(studioRoot, ".studio")).absolutePath;
  if (`${absolutePath}${sep}`.startsWith(`${own}${sep}`)) throw invalid([{ pointer: "", rule: "backup.insideStudio" }], "BackupPath");
  return absolutePath;
}

async function newFile(studioRoot: string, path: string): Promise<string> {
  const place = await named(path);
  if (place.type !== "missing") throw alreadyThere("file with this name");
  return outside(studioRoot, place);
}

interface Place<Log, Found extends Differences> {
  kept: KeptDatabase<Log, Found>;
  studioRoot: string;
  studioId: StudioId<"studio">;
}

/** Writes a backup to a new file, with its manifest beside it. Other processes may go on meanwhile. `nothing` says that there is no database. */
export async function backupKept<Log, Found extends Differences>({ kept, studioRoot, studioId, to, nothing }: Place<Log, Found> & { to: string; nothing: string }): Promise<BackupManifest> {
  const target = await newFile(studioRoot, to);
  // Brings it in line first: a deletion that was stopped is not carried on in the backup.
  if (await kept.read(studioRoot, () => true) === null) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: nothing });
  return backupDatabase({ path: await kept.pathIn(studioRoot), definition: kept.definition, target, studioId });
}

export interface RestoreKeptOptions {
  studioRoot: string;
  /** Made by a backup, an upgrade or an earlier restoring. */
  backup: string;
  /** A new file for what is replaced. */
  replaced: string;
  /** Without it nothing changes. */
  apply?: boolean;
  definition?: DatabaseDefinition;
}

/** Puts a backup in the place of the database, without what the log says is gone. */
export async function restoreKept<Log, Found extends Differences, Early, Content>({ kept, studioRoot, studioId, backup, replaced, apply = false, definition = kept.definition, early, contentOf, rest, before }: Place<Log, Found> & RestoreKeptOptions & {
  /** What the backup holds before it is brought in line. */
  early: (handle: ReadHandle, log: Log) => Early;
  contentOf: (handle: ReadHandle) => Content;
  /** Takes out of the backup what must not go on by itself. */
  rest?: (handle: WriteHandle) => void;
  /** Runs before a sound database is replaced, when nobody else can write any more. */
  before?: (read: <T>(work: (handle: ReadHandle) => T) => T, log: Log) => Promise<void>;
}) {
  const log = await kept.readLog(studioRoot);
  const { absolutePath: source } = await named(backup);
  const aside = await newFile(studioRoot, replaced);
  const path = await kept.pathIn(studioRoot);

  /** What there is now, or null when it cannot be read; without a database, `none`. */
  function contentNow(): Content | "none" | null {
    try {
      const db = kept.openIfThere(path, definition);
      if (!db) return "none";
      try {
        return db.read(contentOf);
      } finally {
        db.close();
      }
    } catch (error) {
      // Damaged, or of an older build. A newer one's is not replaced.
      const { code, details } = error as StudioError;
      if (["INTEGRITY_FAILED", "RECOVERY_REQUIRED"].includes(code) || (code === "UNSUPPORTED_VERSION" && (details as { direction?: string }).direction === "older")) return null;
      throw error;
    }
  }

  const now = contentNow();
  // Beside the file that the person named, as it may hold what was deleted.
  const copy = temporaryPath(aside);
  try {
    await restoreDatabase({ backup: source, definition, target: copy, studioId });
    // This copy needs no backup of its own.
    await migrateDatabase({ path: copy, definition: { ...definition, authority: "rebuildable" } });
    const db = openDatabase({ path: copy, definition });
    let found: { early: Early; content: Content };
    try {
      const first = db.read((handle) => early(handle, log));
      if (rest) db.transaction(rest);
      kept.settle(db, log);
      db.compact();
      found = { early: first, content: db.read(contentOf) };
    } finally {
      db.close();
    }
    return {
      ...found, now, log, isWritten: apply,
      /** What `replaced` holds: a backup, the files of a damaged database as they were, or nothing, as there was none. Null in a preview. */
      replaced: apply ? await replaceDatabase({ path, definition, from: copy, aside, studioId, before: async (read) => before?.(read, log) }) : null,
    };
  } finally {
    await removeDatabaseFiles(copy).catch(() => {});
  }
}

export interface UpgradeOptions {
  studioRoot: string;
  /** An existing directory for the backup. */
  to: string;
  /** Without it nothing changes. */
  apply?: boolean;
  definition?: DatabaseDefinition;
}
export interface Upgrade {
  status: "changed" | "unchanged";
  isWritten: boolean;
  from: number;
  to: number;
  /** The new file with the database as it was. */
  backup: string | null;
}

/** Brings a database of an older build to this one's version, after a backup. No other command does it by the way. */
export async function upgradeKept<Log, Found extends Differences>({ kept, studioRoot, studioId, to, apply = false, definition = kept.definition }: Place<Log, Found> & UpgradeOptions): Promise<Upgrade> {
  const place = await named(to);
  if (place.type !== "directory") throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "The directory for the backup is not there." });
  const backupDirectory = await outside(studioRoot, place);
  const path = await kept.pathIn(studioRoot);
  const latest = definition.migrations.length;
  let from = latest;
  try {
    kept.openIfThere(path, definition)?.close();
  } catch (error) {
    if (!(error instanceof StudioError) || error.code !== "UNSUPPORTED_VERSION") throw error;
    const { found, direction } = (error as StudioError<"UNSUPPORTED_VERSION">).details;
    if (direction !== "older") throw error;
    from = found;
  }
  if (from === latest) return { status: "unchanged", isWritten: false, from, to: latest, backup: null };
  if (!apply) return { status: "changed", isWritten: false, from, to: latest, backup: null };
  const { applied, backup } = await migrateDatabase({ path, definition, backupDirectory, studioId });
  return { status: applied.length > 0 ? "changed" : "unchanged", isWritten: applied.length > 0, from, to: latest, backup: backup ? join(backupDirectory, basename(backup.path)) : null };
}

export interface NewLog {
  status: "changed" | "unchanged";
  isWritten: boolean;
}

/**
 * Begins the log of what must not come back anew, when it is lost. What it said
 * is not known any more: an older backup can bring that back.
 */
export async function beginNewLog<Log, Found extends Differences>({ kept, studioRoot, hasLog, apply = false }: Omit<Place<Log, Found>, "studioId"> & { hasLog: (studioRoot: string) => Promise<boolean>; apply?: boolean }): Promise<NewLog> {
  if (await hasLog(studioRoot)) return { status: "unchanged", isWritten: false };
  if (apply) {
    await kept.beginLog(studioRoot);
    // What the database itself says goes into it at once.
    await kept.read(studioRoot, () => null).catch((error: unknown) => {
      // A database that is damaged as well says nothing. Whatever is put in its place needs the log first.
      if (!(error instanceof StudioError) || !["INTEGRITY_FAILED", "RECOVERY_REQUIRED", "UNSUPPORTED_VERSION"].includes(error.code)) throw error;
    });
  }
  return { status: "changed", isWritten: apply };
}
