// Backing up the execution database, putting a backup back and upgrading it, as
// for the sessions (M3-ADR-0039); storage/kept-copies.ts does it.

import { type ReadHandle, deletedTasks, keptExecution } from "#execution/database.ts";
import { hasDeletions } from "#execution/deletions.ts";
import type { StudioId } from "#protocol/ids.ts";
import { readStudio } from "#registry/studio.ts";
import { type BackupManifest, type NewLog, type RestoreKeptOptions, type Upgrade, type UpgradeOptions, backupKept, beginNewLog, restoreKept, upgradeKept } from "#storage/index.ts";

export type { NewLog, Upgrade, UpgradeOptions };

/** Writes a backup to a new file, with its manifest beside it. Other processes may go on meanwhile. */
export async function backupTasks({ studioRoot, to }: { studioRoot: string; to: string }): Promise<BackupManifest> {
  const { studioId } = await readStudio(studioRoot);
  return backupKept({ kept: keptExecution, studioRoot, studioId, to, nothing: "No task was ever written down, so there is nothing to back up." });
}

export interface TaskRestoring {
  isWritten: boolean;
  /** How many tasks there are after it. */
  tasks: number;
  /** In the backup, but deleted since: they do not come back. */
  deleted: StudioId<"task">[];
  /** Here now, but not in the backup. Null when what is here cannot be read. */
  missing: StudioId<"task">[] | null;
  /** Changed since the backup, so they are again as they were then, also one that was cancelled since. Nothing else holds what they say now. */
  older: StudioId<"task">[] | null;
  /** Attempts that the backup holds as at work. What has become of them since is for reconciling to find out. */
  atWorkThen: StudioId<"attempt">[];
  /** At work now, and not in the backup. Their work trees stay, and reconciling finds them. */
  atWorkNow: StudioId<"attempt">[] | null;
  /** What `replaced` holds: a backup, the files of a damaged database as they were, or nothing, as there was none. Null in a preview. */
  replaced: "backup" | "damagedFiles" | "nothing" | null;
}

/** Each task by its ID, with what tells one state of it from another. */
const tasksIn = (handle: ReadHandle) => new Map(handle.all<{ task_id: StudioId<"task">; version: string }>(`
  SELECT task_id, state || ' ' || state_version || ' ' || (SELECT group_concat(revision || ' ' || recorded_at) FROM task_revisions WHERE task_revisions.task_id = tasks.task_id) AS version
  FROM tasks ORDER BY created_at, task_id`).map((row) => [row.task_id, row.version]));
const contentOf = (handle: ReadHandle) => ({ tasks: tasksIn(handle), atWork: handle.all<{ attempt_id: StudioId<"attempt"> }>("SELECT attempt_id FROM leases ORDER BY attempt_id").map(({ attempt_id: id }) => id) });

/** Puts a backup in the place of the execution database, without the tasks that were deleted since. */
export async function restoreTasks({ studioRoot, ...options }: RestoreKeptOptions): Promise<TaskRestoring> {
  const { studioId } = await readStudio(studioRoot);
  const { early, content, now: found, log, isWritten, replaced } = await restoreKept({ ...options, kept: keptExecution, studioRoot, studioId, early: deletedTasks, contentOf });
  const now = found === null ? null : found === "none" ? [] : [...found.tasks].filter(([id]) => !log.has(id));
  return {
    isWritten, tasks: content.tasks.size, deleted: early as StudioId<"task">[],
    missing: now && now.filter(([id]) => !content.tasks.has(id)).map(([id]) => id),
    older: now && now.filter(([id, version]) => content.tasks.has(id) && content.tasks.get(id) !== version).map(([id]) => id),
    atWorkThen: content.atWork, atWorkNow: found === null ? null : found === "none" ? [] : found.atWork.filter((id) => !content.atWork.includes(id)),
    replaced,
  };
}

/** Brings a database of an older build to this one's version, after a backup. No other command does it by the way. */
export async function upgradeTasks({ studioRoot, ...options }: UpgradeOptions): Promise<Upgrade> {
  const { studioId } = await readStudio(studioRoot);
  return upgradeKept({ ...options, kept: keptExecution, studioRoot, studioId });
}

/** Begins the log of the deleted tasks anew, when it is lost. An older backup can then bring back what was deleted. */
export async function beginNewTaskLog({ studioRoot, apply }: { studioRoot: string; apply?: boolean }): Promise<NewLog> {
  await readStudio(studioRoot);
  return beginNewLog({ kept: keptExecution, studioRoot, hasLog: hasDeletions, apply });
}

/**
 * For a whole Studio that was put back (M6-ADR-0077): whoever was at work then
 * works for the other copy, if at all. No question of that time can be answered
 * any more, no yes can be used, and nobody drives a workflow. The attempts and
 * their leases stay, for reconciling to find out what has become of them.
 */
export async function layToRest(studioRoot: string): Promise<void> {
  if (await keptExecution.read(studioRoot, () => true) === null) return;
  await keptExecution.change(studioRoot, (handle) => {
    handle.run("UPDATE operations SET state = 'dropped', ended_at = ? WHERE state IN ('waiting', 'approved')", new Date().toISOString());
    handle.run("UPDATE workflows SET driver = NULL, heard_at = NULL WHERE driver IS NOT NULL");
  });
}
