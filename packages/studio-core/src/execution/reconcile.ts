// After a stop of any kind (M4-ADR-0051): what the database, the work trees and
// the processes say, put together. What can be repeated is repeated, what is
// known to be over is written down, and the rest is left to a person. No process
// is ever started again or stopped here.

import { StudioError, toStudioError } from "#protocol/errors.ts";
import type { StudioId } from "#protocol/ids.ts";
import { withStudioLock } from "#project/write-lock.ts";
import { readProjects } from "#registry/projects.ts";
import { type AttemptRecord, UNKNOWN_USE, attemptRecords, endAttemptRecord, isLive, raiseFence, release, writePlace } from "#execution/attempt-records.ts";
import { type Attempt, attemptOf, observe, treesOfProject } from "#execution/attempts.ts";
import { type ReadHandle, keptExecution } from "#execution/database.ts";
import { type Repository, repositoryOf } from "#execution/git.ts";
import { type StepOptions, type StepResult, carryOut } from "#execution/steps.ts";
import { type TreePlace, readMark } from "#execution/work-tree.ts";

/**
 * - `repeated`: a step outside of the database was still to do; see `steps`.
 * - `closed`: it was over, and that is written down now. Its task can be claimed again, if there is room.
 * - `none`: a process has it, or it waits for one.
 * - `person`: nobody can say whether a process still writes there.
 */
export type ReconcileAction = "repeated" | "closed" | "none" | "person";
export interface Reconciled {
  attempt: Attempt;
  action: ReconcileAction;
  /** Its work tree was there, but the database did not know it, as after an older backup was put back. */
  wasUnknown: boolean;
}
export interface Reconciliation {
  isWritten: boolean;
  attempts: Reconciled[];
  /** What was done outside of the database. Empty in a preview. */
  steps: StepResult[];
  /** Projects whose repositories could not be looked at, so there may be work trees that nobody knows. */
  unread: { projectId: StudioId<"project">; error: StudioError }[];
}

interface UnknownTree { place: TreePlace; fence: number }

/** The work trees that Git knows and the database does not. */
async function unknownTrees(studioRoot: string): Promise<{ unknown: UnknownTree[]; unread: Reconciliation["unread"] }> {
  const [unknown, unread]: [UnknownTree[], Reconciliation["unread"]] = [[], []];
  for (const { projectId, root } of await readProjects(studioRoot)) {
    try {
      const { directory, prefix }: Repository = await repositoryOf(root);
      const trees = await treesOfProject(studioRoot, projectId, directory);
      const known = new Set(await keptExecution.read(studioRoot, (handle) => attemptRecords(handle, projectId).map(({ place }) => place.attemptId)) ?? []);
      for (const { attemptId, path, branch, fence } of trees) if (!known.has(attemptId)) unknown.push({ place: { attemptId, projectId, repository: directory, path, prefix, branch: branch ?? `studio/${attemptId}` }, fence });
    } catch (reason) {
      const error = toStudioError(reason);
      // One without a repository has no work trees.
      if (!(error.code === "DIRTY_CONFLICT" && (error as StudioError<"DIRTY_CONFLICT">).details.issues[0].rule === "repository.none")) unread.push({ projectId, error });
    }
  }
  return { unknown, unread };
}

const openRecords = (handle: ReadHandle) => attemptRecords(handle, null).filter(({ lease, pending }) => lease || pending.length > 0);

/** Says how everything stands, and with `apply` does what can be done without asking. For the Studio's owner. */
export async function reconcileAttempts({ apply = false, ...options }: StepOptions & { apply?: boolean }): Promise<Reconciliation> {
  const { studioRoot } = options;
  // Without a database there is nothing to compare, but there may be work trees.
  const look = async (): Promise<Reconciliation> => {
    const { unknown, unread } = await unknownTrees(studioRoot);
    const strangers: AttemptRecord[] = [];
    for (const { place } of unknown) {
      const mark = await readMark(place);
      strangers.push({ place, tree: "ready", lease: { process: mark === "damaged" ? null : mark, renewedAt: null, expiresAt: null }, pending: [], attempt: null });
    }
    const records = await keptExecution.read(studioRoot, openRecords) ?? [];
    const observed = await observe([...strangers, ...records]);
    if (apply && strangers.length > 0) {
      await keptExecution.change(studioRoot, (handle) => {
        for (const [index, { place, fence }] of unknown.entries()) {
          if (attemptRecords(handle, null, "workspaces.attempt_id = ?", place.attemptId).length > 0) continue;
          raiseFence(handle, place.projectId, fence);
          writePlace(handle, place, "ready", observed[index].standing === "over" ? undefined : strangers[index].lease!.process);
        }
      });
    }
    const steps = apply ? await carryOut(options) : [];
    const attempts: Reconciled[] = [];
    for (const [index, one] of observed.entries()) {
      const wasUnknown = index < strangers.length;
      const { record, standing, fate } = one;
      if (apply && !wasUnknown && standing === "over") {
        await keptExecution.change(studioRoot, (handle) => {
          const [found] = attemptRecords(handle, null, "workspaces.attempt_id = ?", record.place.attemptId);
          // A person has given it up since. That it is over cannot change any more.
          if (!found?.lease) return;
          if (isLive(found)) endAttemptRecord(handle, found, "interrupted", fate === "neverBegan" ? null : UNKNOWN_USE, "interrupt");
          release(handle, record.place.attemptId);
        });
      }
      const action = standing === "over" ? "closed" : standing === "quarantined" ? "person" : record.pending.length > 0 ? "repeated" : "none";
      attempts.push({ attempt: attemptOf(one), action, wasUnknown });
    }
    return { isWritten: apply, attempts, steps, unread };
  };
  return apply ? withStudioLock(studioRoot, look) : look();
}
