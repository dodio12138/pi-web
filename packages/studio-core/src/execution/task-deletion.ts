// Deleting a task for good (M4-ADR-0047, 0062): its words, its attempts, results
// and receipts, and the names by which Studio kept its commits.

import type { StudioId } from "#protocol/ids.ts";
import { withStudioLock } from "#project/write-lock.ts";
import { hidden } from "#registry/projects.ts";
import { attemptRecords } from "#execution/attempt-records.ts";
import { keptExecution } from "#execution/database.ts";
import { noteDeletion } from "#execution/deletions.ts";
import { type KeptCommit, keptCommits } from "#execution/result-records.ts";
import { letGo } from "#execution/steps.ts";
import { stepFrom } from "#execution/task-rules.ts";
import { type ChangeTaskOptions, type Dependent, assertPerson, changedMeanwhile, dependentsAfter, taskFor } from "#execution/tasks.ts";

export interface TaskDeletion {
  /** `unchanged`: it was deleted before. */
  status: "changed" | "unchanged";
  isWritten: boolean;
  /** What goes, or null when it is gone. */
  task: {
    projectId: StudioId<"project">; title: string; revisions: number; dependents: Dependent[];
    /** Work trees of its attempts, which stay until they are removed. */
    trees: number;
    /** Sessions of its runs. Their files are the host's, hold what the agent was told, and stay. */
    sessions: number;
    /** What only Studio keeps in the repository, and lets go. Git forgets those that are nowhere else after some weeks; until then their names bring them back. */
    commits: KeptCommit[];
    /** Attempts whose repository is not there, so nobody knows what it keeps. */
    unseen: StudioId<"attempt">[];
  } | null;
  /** False when the repository still has names for its results. Reconciling takes them away. */
  isLetGo: boolean;
}

/**
 * Deletes a task with all its revisions for good, for the Studio's owner: it
 * does not come back from an older backup (M3-ADR-0039). Tasks that depend on
 * it go on naming it, and wait until a person revises them.
 */
export async function deleteTask({ studioRoot, taskId, by, revision, apply = false }: Omit<ChangeTaskOptions, "projectId">): Promise<TaskDeletion> {
  assertPerson(by);
  const found = await keptExecution.read(studioRoot, (handle, deleted) => {
    if (deleted.has(taskId)) return { task: null, places: [] };
    const { task, tasks } = taskFor(handle, taskId, null);
    // Counts up, and none goes by itself. The log has a lock of its own, so a revision of this very moment goes, too.
    if (task.revision !== revision) throw changedMeanwhile();
    stepFrom(task.state, "delete");
    const attempts = attemptRecords(handle, null, "task_id = ?", taskId);
    return {
      places: attempts.filter(({ attempt }) => attempt!.startedAt !== null).map(({ place }) => place),
      task: { projectId: task.projectId, title: task.content.title, revisions: task.revision, dependents: dependentsAfter(tasks, taskId, null), trees: attempts.filter(({ tree }) => tree !== "removed").length, sessions: handle.get<{ count: number }>("SELECT count(*) AS count FROM runs JOIN attempts USING (attempt_id) WHERE task_id = ? AND session_id IS NOT NULL", taskId)!.count },
    };
  });
  if (!found) throw hidden();
  const [commits, unseen]: [KeptCommit[], StudioId<"attempt">[]] = [[], []];
  for (const place of found.places) {
    const kept = await keptCommits(studioRoot, place).catch(() => null);
    if (kept) commits.push(...kept);
    else unseen.push(place.attemptId);
  }
  // The log comes first. From then on every other command does the rest, too, if this one is stopped.
  const isWritten = apply && await noteDeletion(studioRoot, taskId);
  if (apply) await keptExecution.erase(studioRoot);
  // What cannot be done now stands in the outbox.
  const isLetGo = !apply || found.places.length === 0 || await withStudioLock(studioRoot, async () => {
    let isDone = true;
    for (const place of found.places) if ((await letGo(studioRoot, { place })).status !== "done") isDone = false;
    return isDone;
  }).catch(() => false);
  return { status: found.task === null || (apply && !isWritten) ? "unchanged" : "changed", isWritten, task: found.task && { ...found.task, commits, unseen }, isLetGo };
}
