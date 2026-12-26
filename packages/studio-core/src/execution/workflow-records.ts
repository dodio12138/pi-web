// Workflows as the database holds them, and what is told of their tasks
// (M4-ADR-0064, 0065). Only what cannot be told from the tasks is written down:
// what a person agreed to, which attempts were claimed for it, what they allowed
// since, that it shall pause or end, who drives it, and why trying has failed.
//
//   .studio/local/workflows/<workflow>.<task>.<attempt>
//
// stands there from before a model can be asked for that attempt. An older
// database that somebody put back does not know the attempt, and would have it
// done, and paid for, once more.

import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { StudioError } from "#protocol/errors.ts";
import { type StudioId, isId } from "#protocol/ids.ts";
import { hidden } from "#registry/projects.ts";
import { codeOf, disk, ensureDirectory, fileError, sync } from "#storage/files.ts";
import { LEASE_SECONDS, type RunOutcome } from "#execution/attempt-rules.ts";
import { attemptRecords, now } from "#execution/attempt-records.ts";
import { type ReadHandle, type WriteHandle, keptExecution } from "#execution/database.ts";
import type { ProcessIdentity } from "#execution/processes.ts";
import { standingsOf } from "#execution/receipts.ts";
import { decisionsOf, resultsOf } from "#execution/result-records.ts";
import { type Tasks, waitsOf } from "#execution/task-rules.ts";
import { currentTasks, damaged } from "#execution/tasks.ts";
import { type AgreedTask, type AttemptFacts, type ClaimReason, type Halt, type StepStanding, type TaskFacts, type WorkflowContent, type WorkflowState, stateOfWorkflow, stepsOf } from "#execution/workflow-rules.ts";

export interface WorkflowRecord {
  workflowId: StudioId<"workflow">;
  projectId: StudioId<"project">;
  startedAt: string;
  content: WorkflowContent;
  digest: string;
  pausedAt: string | null;
  cancelRequestedAt: string | null;
  cancelledAt: string | null;
  driver: ProcessIdentity | null;
  heardAt: string | null;
}
interface Row { workflow_id: StudioId<"workflow">; project_id: StudioId<"project">; started_at: string; content: string; digest: string; paused_at: string | null; cancel_requested_at: string | null; cancelled_at: string | null; driver: string | null; heard_at: string | null }

/** The workflows of a project, or with `null` of all, the oldest first. */
export function workflowRecords(handle: ReadHandle, projectId: StudioId<"project"> | null, workflowId: string | null = null): WorkflowRecord[] {
  return handle.all<Row>("SELECT * FROM workflows WHERE (? IS NULL OR project_id = ?) AND (? IS NULL OR workflow_id = ?) ORDER BY rowid", projectId, projectId, workflowId, workflowId).map((row) => {
    try {
      return {
        workflowId: row.workflow_id, projectId: row.project_id, startedAt: row.started_at, content: JSON.parse(row.content) as WorkflowContent, digest: row.digest, pausedAt: row.paused_at, cancelRequestedAt: row.cancel_requested_at,
        cancelledAt: row.cancelled_at, driver: row.driver === null ? null : JSON.parse(row.driver) as ProcessIdentity, heardAt: row.heard_at,
      };
    } catch (error) {
      throw damaged(error);
    }
  });
}
/** The one place that decides who may see a workflow: its project, and `null`, the Studio's owner. */
export function workflowFor(handle: ReadHandle, workflowId: string, projectId: StudioId<"project"> | null): WorkflowRecord {
  const [found] = isId("workflow", workflowId) ? workflowRecords(handle, projectId, workflowId) : [];
  if (!found) throw hidden();
  return found;
}

const STARTED = ".studio/local/workflows";
export interface StartedAttempt { workflowId: StudioId<"workflow">; taskId: StudioId<"task">; attemptId: StudioId<"attempt"> }
/** What was ever started for a workflow, whatever the database says. To be read before it: what was written down first is in it then. */
export async function startedAttempts(studioRoot: string): Promise<StartedAttempt[]> {
  const names = await readdir(join(studioRoot, STARTED)).catch((error: unknown) => { if (codeOf(error) === "ENOENT") return []; throw fileError(error); });
  return names.flatMap((name) => {
    const [workflowId, taskId, attemptId] = name.split(".");
    return isId("workflow", workflowId) && isId("task", taskId) && isId("attempt", attemptId) ? [{ workflowId, taskId, attemptId }] : [];
  });
}
/** Before the runner is started. The same once more changes nothing. */
export async function noteStarted(studioRoot: string, { workflowId, taskId, attemptId }: StartedAttempt): Promise<void> {
  const directory = await ensureDirectory(studioRoot, STARTED);
  await disk(open(join(directory, `${workflowId}.${taskId}.${attemptId}`), "a").then((file) => file.close()));
  await disk(sync(directory));
}

/** Everything about one task that counts for a workflow. */
function factsOf(handle: ReadHandle, { workflowId }: WorkflowRecord, { taskId, revision, after }: AgreedTask, tasks: Tasks, started: readonly StartedAttempt[]): TaskFacts {
  const task = tasks.get(taskId) ?? null;
  const decisions = decisionsOf(handle, taskId);
  const facts: TaskFacts = { task, isAccepted: decisions.some((one) => one.decision === "accepted" && one.taskRevision === revision), waits: [], attempts: [], isSentBack: false, hasResult: false, checks: [], strangers: 0, permits: new Set() };
  // Nothing takes that back, so the rest does not matter.
  if (facts.isAccepted || !task) return facts;
  const claimed = new Map(handle.all<{ attempt_id: string; claimed_as: ClaimReason }>("SELECT attempt_id, claimed_as FROM workflow_attempts WHERE workflow_id = ?", workflowId).map((row) => [row.attempt_id, row.claimed_as]));
  const all = attemptRecords(handle, null, "task_id = ?", taskId);
  const attempts = all.filter(({ attempt }) => attempt!.number > after).sort((a, b) => a.attempt!.number - b.attempt!.number).map(({ place: { attemptId }, attempt, lease, tree, isAsking }): AttemptFacts => {
    const run = handle.get<{ outcome: RunOutcome | null; reason: string | null }>("SELECT outcome, reason FROM runs WHERE attempt_id = ?", attemptId);
    const commands = (state: "denied" | "unknown") => handle.get("SELECT 1 FROM operations JOIN runs USING (run_id) WHERE attempt_id = ? AND operations.state = ?", attemptId, state) !== undefined;
    return {
      attemptId, status: attempt!.status, hasBegun: attempt!.startedAt !== null, endedAt: attempt!.endedAt, outcome: run?.outcome ?? null, reason: run?.reason ?? null, isTreeMade: tree !== "making", isAsking,
      lease: lease && { work: lease.work, isOverdue: lease.expiresAt !== null && lease.expiresAt < now() }, hasNo: commands("denied"), hasDoubt: commands("unknown"), claimedAs: claimed.get(attemptId) ?? null,
    };
  });
  const worked = attempts.findLast(({ hasBegun }) => hasBegun);
  const result = worked && resultsOf(handle, worked.attemptId).at(-1);
  const known = new Set<string>(all.map(({ place: { attemptId } }) => attemptId));
  return {
    ...facts, waits: waitsOf(task, tasks), attempts, isSentBack: decisions.at(-1)?.decision === "sentBack" && decisions.at(-1)!.attemptId === attempts.at(-1)?.attemptId, hasResult: result !== undefined,
    checks: !result ? [] : standingsOf(handle, result, task).filter(({ criterion: { kind } }) => kind !== "manual").map(({ criterion: { criterionId }, state, receipt }) => ({ criterionId, state, wasUnseen: receipt?.outcome != null && "endedBy" in receipt.outcome && receipt.outcome.endedBy === "crash" })),
    strangers: started.filter((one) => one.workflowId === workflowId && one.taskId === taskId && !known.has(one.attemptId)).length,
    permits: new Set(handle.all<{ place: string }>("SELECT place FROM workflow_permits WHERE workflow_id = ? AND task_id = ?", workflowId, taskId).map(({ place }) => place)),
  };
}

export interface Look { steps: StepStanding[]; state: WorkflowState }
/** Reads how workflows stand, each project's tasks only once. `started`: from `startedAttempts`, read before the database. */
export function lookerIn(handle: ReadHandle, started: readonly StartedAttempt[]) {
  const projects = new Map<string, Tasks>();
  const tasksOf = (projectId: StudioId<"project">) => {
    if (!projects.has(projectId)) projects.set(projectId, currentTasks(handle, projectId));
    return projects.get(projectId)!;
  };
  /** `withoutHalts`: as if nothing had been tried yet. */
  const lookAt = (record: WorkflowRecord, { withoutHalts = false }: { withoutHalts?: boolean } = {}): Look => {
    const halts = new Map(withoutHalts ? [] : handle.all<{ step_id: string; content: string }>("SELECT step_id, content FROM workflow_halts WHERE workflow_id = ?", record.workflowId).map((row) => [row.step_id, JSON.parse(row.content) as Halt]));
    const known = new Map(record.content.tasks.map(({ taskId }) => [taskId as string, factsFor(record, taskId)]));
    const steps = stepsOf(record.content, (taskId) => known.get(taskId)!, halts);
    return { steps, state: stateOfWorkflow({ isCancelled: record.cancelledAt !== null, isCancelling: record.cancelRequestedAt !== null, isPaused: record.pausedAt !== null, isDriven: record.driver !== null }, steps) };
  };
  const factsFor = (record: WorkflowRecord, taskId: string) => factsOf(handle, record, record.content.tasks.find((one) => one.taskId === taskId)!, tasksOf(record.projectId), started);
  return { tasksOf, lookAt, factsFor };
}

// Who drives a workflow. There is one at most, and it is known by its process.

const same = (one: ProcessIdentity | null, other: ProcessIdentity | null) => JSON.stringify(one) === JSON.stringify(other);
/** The workflow, if this process still drives it. An older database may say otherwise, and then it has to stop. */
export function drivenBy(handle: ReadHandle, workflowId: string, own: ProcessIdentity): WorkflowRecord | null {
  const [record] = workflowRecords(handle, null, workflowId);
  return record && same(record.driver, own) ? record : null;
}
/** Takes it over from `before`, of whom it is known that it is gone, or from nobody. False when somebody else was faster, or a person has cancelled it. */
export const takeDriving = (studioRoot: string, workflowId: string, before: ProcessIdentity | null, own: ProcessIdentity): Promise<boolean> => keptExecution.change(studioRoot, (handle) => {
  const record = workflowFor(handle, workflowId, null);
  if (!same(record.driver, before) || record.cancelRequestedAt !== null) return false;
  handle.run("UPDATE workflows SET driver = ?, heard_at = ? WHERE workflow_id = ?", JSON.stringify(own), now(), workflowId);
  return true;
});
export const leaveDriving = (handle: WriteHandle, workflowId: string) => handle.run("UPDATE workflows SET driver = NULL, heard_at = NULL WHERE workflow_id = ?", workflowId);
export const isSilent = ({ heardAt }: Pick<WorkflowRecord, "heardAt">) => heardAt !== null && Date.parse(heardAt) + LEASE_SECONDS * 1000 < Date.now();

export const workflowChanged = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "workflow.changed" }] }, { message: "Something has changed since this was shown. Look at it again." });
