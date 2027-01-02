// How everything of a project stands at one moment, for a page that asks again
// and again (M4-ADR-0068): one read of the database, and no process, Git or file
// of the project. What a task says, and what a result changes, is asked for by
// itself when it is looked at.

import { StudioError, invalid } from "#protocol/errors.ts";
import { type StudioId, isId } from "#protocol/ids.ts";
import { assertOutsideAttempt } from "#protocol/person.ts";
import type { TaskLimits } from "#protocol/task.ts";
import { assertReader, readProjects } from "#registry/projects.ts";
import { firstWords, textOf } from "#execution/command-rules.ts";
import { type Amounts, type RunOutcome, roomOf, shareOf } from "#execution/attempt-rules.ts";
import { type AttemptRecord, type AttemptStatus, attemptRecords } from "#execution/attempt-records.ts";
import { type ReadHandle, keptExecution } from "#execution/database.ts";
import { type CommandRecord, commandRecords, isOpen, waitingCommands } from "#execution/operations.ts";
import { type CriterionStanding, standingsOf } from "#execution/receipts.ts";
import { resultsOf } from "#execution/result-records.ts";
import { type NotAcceptable, obstaclesOf, outsideOf } from "#execution/review.ts";
import { type Requests, requestsOf } from "#execution/runs.ts";
import { type CurrentTask, inOrder } from "#execution/task-rules.ts";
import { type ListedTask, listed } from "#execution/tasks.ts";
import { type Looker, type Workflow, workflowIn } from "#execution/workflows.ts";
import { lookerIn, startedAttempts, workflowRecords } from "#execution/workflow-records.ts";
import { type StepStanding, isGoingOn } from "#execution/workflow-rules.ts";

export interface TaskStanding {
  task: ListedTask;
  /** All that there were, the first one first. */
  attempts: StudioId<"attempt">[];
  limits: TaskLimits | null;
  /** What one more attempt may use at most. Null without limits, and when they are used up. */
  next: Amounts | null;
  /** The last one that there was. */
  attempt: null | {
    attemptId: StudioId<"attempt">;
    number: number;
    status: AttemptStatus;
    startedAt: string | null;
    endedAt: string | null;
    outcome: RunOutcome | null;
    reason: string | null;
    /** What it may use. */
    minutes: number;
    tokens: number;
    requests: Requests;
    /** For how long it has waited for a person until now. That does not count. */
    waitedMs: number;
    isStopping: boolean;
    /** While it is at work: the last tool that has done something, or the command that is running. `what` is a path below the project, or the first words of the command. */
    step: { tool: string; what: string | null; at: string } | null;
    /** When the request was sent to which the model has not answered yet. */
    askedAt: string | null;
  };
  /** The newest workflow that it is in, with its own steps only. */
  workflow: null | (Pick<Workflow, "workflowId" | "state" | "startedAt" | "model" | "driver"> & { steps: StepStanding[]; /** How many tasks it has, and at how many of them something can still come. */ tasks: number; left: number; /** Whether it is about the task as it says now. */ isCurrent: boolean });
  /** Only while its work waits for the review. */
  review: null | { hasResult: boolean; changes: number; standings: { criterionId: string; kind: CriterionStanding["criterion"]["kind"]; state: CriterionStanding["state"] }[]; obstacles: NotAcceptable[] };
}
export interface Overview {
  /** Each after what it depends on. */
  tasks: TaskStanding[];
  /** The commands that wait for an answer, the oldest first. `number`: which command of its run that is. */
  approvals: (CommandRecord & { number: number })[];
}

interface Told { type: string; occurred_at: string; payload: string }
/** What a run is just doing, from names and times alone. A command has an event when it begins and one when it ends; what the host says of it comes after that. */
function nowIn(handle: ReadHandle, runId: string): Pick<NonNullable<TaskStanding["attempt"]>, "step" | "askedAt"> {
  const last = handle.get<Told>(`
    SELECT type, occurred_at, payload FROM run_events
    WHERE run_id = ? AND type IN ('tool.started', 'tool.completed', 'tool.failed') AND json_extract(payload, '$.tool') IS NOT 'bash' ORDER BY seq DESC LIMIT 1`, runId);
  const asked = handle.get<Told>("SELECT type, occurred_at, payload FROM run_events WHERE run_id = ? AND type IN ('studio.run/requested', 'usage.reported') ORDER BY seq DESC LIMIT 1", runId);
  const askedAt = asked?.type === "studio.run/requested" ? asked.occurred_at : null;
  if (!last) return { step: null, askedAt };
  const { tool, path, operationId } = JSON.parse(last.payload) as Record<string, string | undefined>;
  const [command] = operationId ? commandRecords(handle, "operation_id = ?", operationId) : [];
  return { step: { tool: command ? "bash" : tool ?? "", what: command ? firstWords(textOf(command.operation)) : path ?? null, at: last.occurred_at }, askedAt };
}

const isAtRest = ({ state }: CurrentTask) => state === "accepted" || state === "cancelled";

/** The attempts at each task, the first one first. */
function attemptsByTask(handle: ReadHandle, projectId: StudioId<"project">): Map<string, AttemptRecord[]> {
  const found = new Map<string, AttemptRecord[]>();
  for (const record of attemptRecords(handle, projectId)) if (record.attempt) found.set(record.attempt.taskId, [...found.get(record.attempt.taskId) ?? [], record]);
  for (const records of found.values()) records.sort((a, b) => a.attempt!.number - b.attempt!.number);
  return found;
}
function attemptIn(handle: ReadHandle, last: AttemptRecord | undefined): TaskStanding["attempt"] {
  if (!last?.attempt) return null;
  const { place: { attemptId }, attempt: { number, status, startedAt, endedAt, reservations } } = last;
  const run = handle.get<{ run_id: string; outcome: RunOutcome | null; reason: string | null }>("SELECT run_id, outcome, reason FROM runs WHERE attempt_id = ?", attemptId);
  const events = !run ? [] : handle.all<{ type: string; payload: string }>("SELECT type, payload FROM run_events WHERE run_id = ? AND type IN ('usage.reported', 'studio.run/requested')", run.run_id);
  const asked = !run ? [] : handle.all<{ asked_at: string; until: string }>(`
    SELECT asked_at, coalesce(answered_at, ended_at, ?) AS until FROM operations WHERE run_id = ? AND (answered_at IS NOT NULL OR state IN ('waiting', 'dropped'))`, new Date().toISOString(), run.run_id);
  const setAside = (name: string) => reservations.find(({ dimension }) => dimension === name)?.reserved ?? 0;
  return {
    attemptId, number, status, startedAt, endedAt, outcome: run?.outcome ?? null, reason: run?.reason ?? null, minutes: setAside("minutes"), tokens: setAside("tokens"),
    requests: requestsOf(events.map(({ type, payload }) => ({ type, payload: JSON.parse(payload) as Record<string, string | number | null> }))),
    waitedMs: asked.reduce((sum, { asked_at: from, until }) => sum + Math.max(0, Date.parse(until) - Date.parse(from)), 0),
    isStopping: handle.get("SELECT 1 FROM stop_requests WHERE attempt_id = ?", attemptId) !== undefined,
    ...(run && status === "running" ? nowIn(handle, run.run_id) : { step: null, askedAt: null }),
  };
}

function reviewIn(handle: ReadHandle, attemptId: string, task: CurrentTask): NonNullable<TaskStanding["review"]> {
  const result = resultsOf(handle, attemptId).at(-1);
  if (!result) return { hasResult: false, changes: 0, standings: [], obstacles: ["criteria"] };
  const standings = standingsOf(handle, result, task);
  return {
    hasResult: true, changes: result.changes.length, standings: standings.map(({ criterion: { criterionId, kind }, state }) => ({ criterionId, kind, state })), obstacles: obstaclesOf(standings, outsideOf(result, task), task),
  };
}

/** The newest workflow of each task. One whose tasks are all at rest is not looked at more closely than it has to be. */
function workflowsIn(handle: ReadHandle, looker: Looker, projectId: StudioId<"project">): Map<string, NonNullable<TaskStanding["workflow"]>> {
  const found = new Map<string, NonNullable<TaskStanding["workflow"]>>();
  const tasks = looker.tasksOf(projectId);
  for (const record of workflowRecords(handle, projectId).reverse()) {
    const own = record.content.tasks.filter(({ taskId }) => { const task = tasks.get(taskId); return task && !isAtRest(task) && !found.has(taskId); });
    if (own.length === 0) continue;
    const { workflowId, state, startedAt, model, driver, steps } = workflowIn(looker, record);
    for (const { taskId, revision } of own) {
      found.set(taskId, { workflowId, state, startedAt, model, driver, steps: steps.filter((step) => step.taskId === taskId), tasks: record.content.tasks.length, left: new Set(steps.filter(isGoingOn).map((step) => step.taskId)).size, isCurrent: revision === tasks.get(taskId)!.revision });
    }
  }
  return found;
}

function overviewIn(handle: ReadHandle, looker: Looker, projectId: StudioId<"project">): Overview {
  const tasks = looker.tasksOf(projectId);
  const workflows = workflowsIn(handle, looker, projectId);
  const attempts = attemptsByTask(handle, projectId);
  return {
    tasks: inOrder([...tasks.values()]).map((task) => {
      const own = attempts.get(task.taskId) ?? [];
      const attempt = isAtRest(task) ? null : attemptIn(handle, own.at(-1));
      return { task: listed(task, tasks), attempts: own.map(({ place }) => place.attemptId), limits: task.content.limits ?? null, next: task.content.limits ? shareOf(roomOf(task.content.limits, task.spent)) : null, attempt, workflow: workflows.get(task.taskId) ?? null, review: task.state === "review" && attempt ? reviewIn(handle, attempt.attemptId, task) : null };
    }),
    approvals: waitingCommands(handle, projectId).filter((one) => isOpen(handle, one)).map((one) => ({
      ...one, number: handle.get<{ count: number }>("SELECT count(*) AS count FROM operations WHERE run_id = ? AND rowid <= (SELECT rowid FROM operations WHERE operation_id = ?)", one.runId, one.operationId)!.count,
    })),
  };
}

/** All tasks of a project with what is at work, what waits for the person and what became of it. */
export async function readOverview({ studioRoot, projectId }: { studioRoot: string; projectId: StudioId<"project"> }): Promise<Overview> {
  if (!isId("project", projectId)) throw invalid([{ pointer: "/projectId", rule: "id.invalid" }], "ProjectId");
  await assertReader(studioRoot, projectId);
  const started = await startedAttempts(studioRoot);
  return await keptExecution.read(studioRoot, (handle) => overviewIn(handle, lookerIn(handle, started), projectId)) ?? { tasks: [], approvals: [] };
}

/**
 * The same of every project of this Studio, at one moment and in one read, for
 * the person who owns it (M5-ADR-0075): no project may ask, nor anything that
 * an attempt has started. One whose tasks are all at rest is not read, and has
 * none here. Null for one of which something is damaged.
 */
export async function readOverviews(studioRoot: string): Promise<Map<StudioId<"project">, Overview | null>> {
  assertOutsideAttempt();
  const projects = await readProjects(studioRoot);
  const started = await startedAttempts(studioRoot);
  const nothing = (): Overview => ({ tasks: [], approvals: [] });
  const found = await keptExecution.read(studioRoot, (handle) => {
    const looker = lookerIn(handle, started);
    const open = new Set(handle.all<{ project_id: string }>("SELECT DISTINCT project_id FROM tasks WHERE state NOT IN ('accepted', 'cancelled')").map((row) => row.project_id));
    return projects.map(({ projectId }): [StudioId<"project">, Overview | null] => {
      try {
        return [projectId, open.has(projectId) ? overviewIn(handle, looker, projectId) : nothing()];
      } catch (error) {
        if (error instanceof StudioError && error.code === "INTEGRITY_FAILED") return [projectId, null];
        throw error;
      }
    });
  });
  return new Map(found ?? projects.map(({ projectId }) => [projectId, nothing()]));
}
