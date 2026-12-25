// Backing up the context database, putting a backup back and upgrading it
// (M3-ADR-0039). Old copies go to places outside `.studio/` that the person
// names. They still hold what is deleted later, and no command here changes them.

import { basename, dirname, join, resolve, sep } from "node:path";
import { beginClosings, hasClosings, noteEnds, readClosings } from "#context/closings.ts";
import { type ReadHandle, contextDatabase, contextPath, differences, openIfThere, readContext, settle } from "#context/database.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { resolveInsideRoot, type ResolvedPath } from "#protocol/fs-path.ts";
import type { StudioId } from "#protocol/ids.ts";
import { alreadyThere, readStudio } from "#registry/studio.ts";
import { removeDatabaseFiles, temporaryPath } from "#storage/files.ts";
import { type BackupManifest, type DatabaseDefinition, backupDatabase, migrateDatabase, openDatabase, replaceDatabase, restoreDatabase } from "#storage/index.ts";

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

/** Writes a backup to a new file, with its manifest beside it. Other processes may go on meanwhile. */
export async function backupContext({ studioRoot, to }: { studioRoot: string; to: string }): Promise<BackupManifest> {
  const { studioId } = await readStudio(studioRoot);
  const target = await newFile(studioRoot, to);
  // Brings it in line first: a deletion that was stopped is not carried on in the backup.
  if (await readContext(studioRoot, () => true) === null) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "No session was ever assigned, so there is nothing to back up." });
  return backupDatabase({ path: await contextPath(studioRoot), definition: contextDatabase, target, studioId });
}

export interface RestoreContextOptions {
  studioRoot: string;
  /** Made by `backupContext`, or by an upgrade or an earlier restoring. */
  backup: string;
  /** A new file for what is replaced. */
  replaced: string;
  /** Without it nothing changes. */
  apply?: boolean;
  definition?: DatabaseDefinition;
}

export interface Restoring {
  isWritten: boolean;
  /** How many records there are after it. */
  records: number;
  /** In the backup, but deleted since: they do not come back. */
  deleted: StudioId<"session">[];
  /** In a project in the backup, but taken out since: they come back as taken out. */
  ended: StudioId<"session">[];
  /** Here now, but not in the backup. Null when what is here cannot be read. */
  missing: StudioId<"session">[] | null;
  /** How many notes are here now, but not in the backup, or not as they are now. Nothing else holds what they say. */
  missingNotes: number | null;
  /** What `replaced` holds: a backup, the files of a damaged database as they were, or nothing, as there was none. Null in a preview. */
  replaced: "backup" | "damagedFiles" | "nothing" | null;
}

/** The IDs of the records, and every revision of the notes. */
const contentOf = (handle: ReadHandle) => ({
  records: handle.all<{ session_id: string }>("SELECT session_id FROM sessions").map((row) => row.session_id),
  revisions: handle.all<{ session_id: string; note_id: string; revision: number; recorded_at: string }>("SELECT session_id, note_id, revision, recorded_at FROM note_revisions"),
});

/** What there is now, or null when it cannot be read. */
async function contentNow(studioRoot: string, definition: DatabaseDefinition): Promise<ReturnType<typeof contentOf> | null> {
  try {
    const db = openIfThere(await contextPath(studioRoot), definition);
    if (!db) return { records: [], revisions: [] };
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

/** Puts a backup in the place of the context database, without what was deleted or taken out since. */
export async function restoreContext({ studioRoot, backup, replaced, apply = false, definition = contextDatabase }: RestoreContextOptions): Promise<Restoring> {
  const { studioId } = await readStudio(studioRoot);
  const closings = await readClosings(studioRoot);
  const { absolutePath: source } = await named(backup);
  const aside = await newFile(studioRoot, replaced);
  const path = await contextPath(studioRoot);
  const now = await contentNow(studioRoot, definition);
  // Beside the file that the person named, as it may hold what was deleted.
  const copy = temporaryPath(aside);
  try {
    await restoreDatabase({ backup: source, definition, target: copy, studioId });
    // This copy needs no backup of its own.
    await migrateDatabase({ path: copy, definition: { ...definition, authority: "rebuildable" } });
    const db = openDatabase({ path: copy, definition });
    let result: Restoring;
    try {
      const { deleted, ended } = db.read((handle) => differences(handle, closings));
      settle(db, closings);
      db.compact();
      const { records, revisions } = db.read(contentOf);
      const revisionKey = ({ note_id: id, revision, recorded_at: at }: (typeof revisions)[number]) => `${id} ${revision} ${at}`;
      const kept = new Set(revisions.map(revisionKey));
      const isGone = (...known: string[]) => known.some((id) => closings.deleted.has(id));
      const ids = (list: readonly string[]) => list as StudioId<"session">[];
      result = {
        isWritten: false, records: records.length, deleted: ids(deleted), ended: ids(ended.map((row) => row.session_id)),
        missing: now && ids(now.records.filter((id) => !records.includes(id) && !isGone(id))),
        missingNotes: now && new Set(now.revisions.filter((row) => !isGone(row.session_id, row.note_id) && !kept.has(revisionKey(row))).map((row) => row.note_id)).size,
        replaced: null,
      };
    } finally {
      db.close();
    }
    if (!apply) return result;
    return {
      ...result, isWritten: true,
      replaced: await replaceDatabase({
        path, definition, from: copy, aside, studioId,
        // Taken out by a command that was stopped, or is just at it: the only trace is in what gets replaced.
        before: async (read) => noteEnds(studioRoot, read((handle) => differences(handle, closings).unnoted)),
      }),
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
export async function upgradeContext({ studioRoot, to, apply = false, definition = contextDatabase }: UpgradeOptions): Promise<Upgrade> {
  const { studioId } = await readStudio(studioRoot);
  const place = await named(to);
  if (place.type !== "directory") throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "The directory for the backup is not there." });
  const backupDirectory = await outside(studioRoot, place);
  const path = await contextPath(studioRoot);
  const latest = definition.migrations.length;
  let from = latest;
  try {
    openIfThere(path, definition)?.close();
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
 * Begins the log of what was taken out and deleted anew, when it is lost.
 * What it said is not known any more: an older backup can bring that back.
 */
export async function beginNewLog({ studioRoot, apply = false }: { studioRoot: string; apply?: boolean }): Promise<NewLog> {
  await readStudio(studioRoot);
  if (await hasClosings(studioRoot)) return { status: "unchanged", isWritten: false };
  if (apply) {
    await beginClosings(studioRoot);
    // What the database itself says is taken out goes into it at once.
    await readContext(studioRoot, () => null);
  }
  return { status: "changed", isWritten: apply };
}
