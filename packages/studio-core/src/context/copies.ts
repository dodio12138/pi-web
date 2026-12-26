// Backing up the context database, putting a backup back and upgrading it
// (M3-ADR-0039). How that is done is the same for every such database:
// storage/kept-copies.ts. Here is what a person has to know of the sessions.

import { hasClosings, noteEnds } from "#context/closings.ts";
import { type ReadHandle, differences, keptContext } from "#context/database.ts";
import type { StudioId } from "#protocol/ids.ts";
import { readStudio } from "#registry/studio.ts";
import {
  type BackupManifest, type NewLog, type RestoreKeptOptions, type Upgrade, type UpgradeOptions, backupKept, beginNewLog as beginNewKeptLog, restoreKept, upgradeKept,
} from "#storage/index.ts";

export type { NewLog, Upgrade, UpgradeOptions };
export type RestoreContextOptions = RestoreKeptOptions;

/** Writes a backup to a new file, with its manifest beside it. Other processes may go on meanwhile. */
export async function backupContext({ studioRoot, to }: { studioRoot: string; to: string }): Promise<BackupManifest> {
  const { studioId } = await readStudio(studioRoot);
  return backupKept({ kept: keptContext, studioRoot, studioId, to, nothing: "No session was ever assigned, so there is nothing to back up." });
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

/** Puts a backup in the place of the context database, without what was deleted or taken out since. */
export async function restoreContext({ studioRoot, ...options }: RestoreContextOptions): Promise<Restoring> {
  const { studioId } = await readStudio(studioRoot);
  const { early: { deleted, ended }, content: { records, revisions }, now: found, log: closings, isWritten, replaced } = await restoreKept({
    ...options, kept: keptContext, studioRoot, studioId, early: differences, contentOf,
    // Taken out by a command that was stopped, or is just at it: the only trace is in what gets replaced.
    before: async (read, log) => noteEnds(studioRoot, read((handle) => differences(handle, log).unnoted)),
  });
  const now = found === "none" ? { records: [], revisions: [] } : found;
  const revisionKey = ({ note_id: id, revision, recorded_at: at }: (typeof revisions)[number]) => `${id} ${revision} ${at}`;
  const kept = new Set(revisions.map(revisionKey));
  const isGone = (...known: string[]) => known.some((id) => closings.deleted.has(id));
  const ids = (list: readonly string[]) => list as StudioId<"session">[];
  return {
    isWritten, records: records.length, deleted: ids(deleted), ended: ids(ended.map((row) => row.session_id)),
    missing: now && ids(now.records.filter((id) => !records.includes(id) && !isGone(id))),
    missingNotes: now && new Set(now.revisions.filter((row) => !isGone(row.session_id, row.note_id) && !kept.has(revisionKey(row))).map((row) => row.note_id)).size,
    replaced,
  };
}

/** Brings a database of an older build to this one's version, after a backup. No other command does it by the way. */
export async function upgradeContext({ studioRoot, ...options }: UpgradeOptions): Promise<Upgrade> {
  const { studioId } = await readStudio(studioRoot);
  return upgradeKept({ ...options, kept: keptContext, studioRoot, studioId });
}

/**
 * Begins the log of what was taken out and deleted anew, when it is lost.
 * What it said is not known any more: an older backup can bring that back.
 */
export async function beginNewLog({ studioRoot, apply }: { studioRoot: string; apply?: boolean }): Promise<NewLog> {
  await readStudio(studioRoot);
  return beginNewKeptLog({ kept: keptContext, studioRoot, hasLog: hasClosings, apply });
}
