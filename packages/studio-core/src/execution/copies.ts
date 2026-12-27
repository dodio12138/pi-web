// Backing up the execution database, putting a backup back and upgrading it, as
// for the sessions (M3-ADR-0039); storage/kept-copies.ts does it.

import { attemptRecords, endAttemptRecord, finish, isLive, release, setTree } from "#execution/attempt-records.ts";
import { type ReadHandle, type WriteHandle, deletedTasks, keptExecution } from "#execution/database.ts";
import { hasDeletions } from "#execution/deletions.ts";
import { type WorkflowRecord, lookerIn, workflowRecords } from "#execution/workflow-records.ts";
import { isOver } from "#execution/workflow-rules.ts";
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
  const { early, content, now: found, log, isWritten, replaced } = await restoreKept({ ...options, kept: keptExecution, studioRoot, studioId, early: deletedTasks, contentOf, rest: layToRest });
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
 * For every database that comes from a backup, before anybody works with it
 * (M6-ADR-0077, 0081). No question of that time can be answered any more, no
 * yes can be used for what begins later, and nothing that was still to be taken
 * away is. A workflow ends, because continuing it would go by what was agreed to
 * then; its tasks stay, and can be started again. The attempts and their leases
 * stay, too, for reconciling to find out what has become of them.
 */
export function layToRest(handle: WriteHandle): void {
  const now = new Date().toISOString();
  handle.run("UPDATE operations SET state = 'dropped', ended_at = ? WHERE state IN ('waiting', 'approved')", now);
  handle.run("UPDATE operations SET taken_back_at = ? WHERE answer = 'run' AND taken_back_at IS NULL", now);
  handle.run("UPDATE outbox SET done_at = ? WHERE done_at IS NULL AND topic <> 'tree.make'", now);
  handle.run("UPDATE workspaces SET state = 'ready' WHERE state = 'removing'");
  handle.run("DELETE FROM workflow_permits");
  handle.run("UPDATE workflows SET driver = NULL, heard_at = NULL WHERE driver IS NOT NULL");
  const looker = lookerIn(handle, []);
  const isLeft = (record: WorkflowRecord) => { try { return !isOver(looker.lookAt(record).state); } catch { return true; } };
  for (const { workflowId } of workflowRecords(handle, null).filter(isLeft)) {
    // While something of it may still be at work it is only asked to end.
    handle.run(`
      UPDATE workflows SET cancel_requested_at = coalesce(cancel_requested_at, ?),
        cancelled_at = CASE WHEN EXISTS (SELECT 1 FROM workflow_attempts JOIN leases USING (attempt_id) WHERE workflow_attempts.workflow_id = workflows.workflow_id) THEN NULL ELSE ? END
      WHERE workflow_id = ?`, now, now, workflowId);
  }
}

/**
 * The same for a whole Studio that was put back in a new folder. Whoever was at
 * work then works for the other copy, if at all, so an attempt whose work tree
 * was not even made has ended. Git knows the work trees that there are.
 */
export function layAllToRest(handle: WriteHandle): void {
  layToRest(handle);
  for (const record of attemptRecords(handle, null)) {
    const { place: { attemptId }, tree } = record;
    if (!finish(handle, "tree.make", attemptId) && tree !== "making") continue;
    if (isLive(record)) endAttemptRecord(handle, record, "interrupted", null);
    release(handle, attemptId);
    setTree(handle, attemptId, "ready");
  }
}
