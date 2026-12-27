// The attempts as the database holds them, and every step that changes one.
// Each function here is a part of a transaction that somebody else has open.

import { StudioError } from "#protocol/errors.ts";
import { createId, isId, type StudioId } from "#protocol/ids.ts";
import type { HostEvent } from "#protocol/run.ts";
import type { ReadHandle, WriteHandle } from "#execution/database.ts";
import { type Amounts, NOTHING, DIMENSIONS, type Dimension, type RunOutcome, roomOf, shareOf } from "#execution/attempt-rules.ts";
import { type Basis, isObjectName } from "#execution/git.ts";
import type { ProcessIdentity } from "#execution/processes.ts";
import { hidden } from "#registry/projects.ts";
import { type TaskStep, stepFrom } from "#execution/task-rules.ts";
import { damaged, taskFor, writeState } from "#execution/tasks.ts";
import type { TreePlace } from "#execution/work-tree.ts";

export type AttemptStatus = "claimed" | "running" | "completed" | "failed" | "interrupted" | "cancelled";
export type Topic = "tree.make" | "tree.remove" | "tree.discard" | "refs.drop";
export type TreeRecord = "making" | "ready" | "removing" | "removed";

export interface Reservation {
  dimension: Dimension;
  reserved: number;
  /** `unknown`: nobody knows how much was used, so all of it counts. That is no number, and not 0. */
  state: "reserved" | "settled" | "unknown";
  used: number | null;
}

export interface Lease {
  /** Null while nobody has begun. */
  process: ProcessIdentity | null;
  renewedAt: string | null;
  expiresAt: string | null;
  /** `run`: for the attempt itself. `check`: Studio runs the checks of the task there, after the attempt has ended. */
  work: "run" | "check";
}

/** One work tree with its attempt. That is null when the database does not know it, because the task was deleted or the database is older. */
export interface AttemptRecord {
  place: TreePlace;
  tree: TreeRecord;
  lease: Lease | null;
  /** What has to be done outside, but is not done yet. */
  pending: Topic[];
  /** It waits for a person to say yes or no to a command. */
  isAsking: boolean;
  /** Processes of commands and checks that were let begin, and of which no end was written down. */
  commands: ProcessIdentity[];
  /** When the first of them began of which nobody could write down any more what process it is. */
  unnamedSince: string | null;
  attempt: null | {
    taskId: StudioId<"task">;
    revision: number;
    number: number;
    fence: number;
    status: AttemptStatus;
    claimedAt: string;
    startedAt: string | null;
    endedAt: string | null;
    basis: Basis;
    reservations: Reservation[];
  };
}

interface Row {
  attempt_id: StudioId<"attempt">; project_id: StudioId<"project">; repository: string; path: string; prefix: string; branch: string; tree: TreeRecord;
  has_lease: number; process: string | null; renewed_at: string | null; expires_at: string | null; lease_work: Lease["work"]; pending: string | null; asking: number; commands: string; unnamed_since: string | null;
  task_id: StudioId<"task"> | null; revision: number; number: number; fence: number; status: AttemptStatus; claimed_at: string; started_at: string | null; ended_at: string | null; basis: string;
  reservations: string | null;
}
const parsed = <T>(text: string): T => {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw damaged(error);
  }
};

/** What names something for Git goes into its commands, and is shown for a person to paste. */
export function withNames<T extends object>(record: T, ...names: unknown[]): T {
  if (!names.every(isObjectName)) throw damaged();
  return record;
}
function branchIn(name: string): string {
  if (!/^(?!-)[^\s\p{Cc}~^:?*[\\]+$/u.test(name)) throw damaged();
  return name;
}
function basisIn(text: string): Basis {
  const basis = parsed<Basis>(text);
  return withNames(basis, basis.commit, basis.tree, ...(basis.goesOn ? [basis.goesOn.base] : []), ...(basis.standsOn ?? []).map(({ commit }) => commit));
}

/** Commands of an agent, and checks of Studio, that were let begin and of which no end was written down. */
const BEGUN = `
  SELECT operations.process, began_at FROM operations JOIN runs USING (run_id) WHERE runs.attempt_id = workspaces.attempt_id AND operations.state = 'running'
  UNION ALL SELECT receipts.process, began_at FROM receipts JOIN results USING (result_id) WHERE results.attempt_id = workspaces.attempt_id AND receipts.state = 'running'`;

/** The attempts of a project, or with `null` of all; `more` narrows that down. The oldest first. */
export function attemptRecords(handle: ReadHandle, projectId: StudioId<"project"> | null, more = "", ...params: string[]): AttemptRecord[] {
  const conditions = [...(projectId === null ? [] : ["workspaces.project_id = ?"]), ...(more ? [more] : [])];
  return handle.all<Row>(`
    SELECT workspaces.attempt_id, workspaces.project_id, repository, path, prefix, branch, workspaces.state AS tree, leases.attempt_id IS NOT NULL AS has_lease, process, renewed_at, expires_at, leases.work AS lease_work,
      (SELECT group_concat(topic, ' ') FROM outbox WHERE outbox.attempt_id = workspaces.attempt_id AND done_at IS NULL) AS pending,
      EXISTS (SELECT 1 FROM operations JOIN runs USING (run_id) WHERE runs.attempt_id = workspaces.attempt_id AND operations.state = 'waiting') AS asking,
      (SELECT json_group_array(json(process)) FROM (${BEGUN}) WHERE process IS NOT NULL) AS commands,
      (SELECT min(began_at) FROM (${BEGUN}) WHERE process IS NULL) AS unnamed_since,
      task_id, revision, number, fence, status, claimed_at, started_at, ended_at, basis,
      (SELECT json_group_array(json_object('dimension', dimension, 'reserved', reserved, 'state', state, 'used', used)) FROM reservations WHERE reservations.attempt_id = workspaces.attempt_id) AS reservations
    FROM workspaces LEFT JOIN leases USING (attempt_id) LEFT JOIN attempts USING (attempt_id)
    ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY claimed_at, workspaces.attempt_id`, ...(projectId === null ? [] : [projectId]), ...params).map((row) => ({
    place: { attemptId: row.attempt_id, projectId: row.project_id, repository: row.repository, path: row.path, prefix: row.prefix, branch: branchIn(row.branch) },
    tree: row.tree,
    lease: row.has_lease ? { process: row.process === null ? null : parsed<ProcessIdentity>(row.process), renewedAt: row.renewed_at, expiresAt: row.expires_at, work: row.lease_work } : null,
    pending: (row.pending?.split(" ") ?? []) as Topic[],
    isAsking: row.asking === 1,
    commands: parsed<ProcessIdentity[]>(row.commands),
    unnamedSince: row.unnamed_since,
    attempt: row.task_id === null ? null : {
      taskId: row.task_id, revision: row.revision, number: row.number, fence: row.fence, status: row.status, claimedAt: row.claimed_at, startedAt: row.started_at, endedAt: row.ended_at, basis: basisIn(row.basis),
      reservations: parsed<Reservation[]>(row.reservations!).sort((a, b) => DIMENSIONS.indexOf(a.dimension) - DIMENSIONS.indexOf(b.dimension)),
    },
  }));
}

/** The one place that decides who may see an attempt: the project of its task, and `null`, the Studio's owner. */
export function attemptFor(handle: ReadHandle, attemptId: string, projectId: StudioId<"project"> | null): AttemptRecord {
  const [found] = isId("attempt", attemptId) ? attemptRecords(handle, projectId, "workspaces.attempt_id = ?", attemptId) : [];
  if (!found) throw hidden();
  return found;
}

export const isLive = ({ attempt }: AttemptRecord) => attempt !== null && ["claimed", "running"].includes(attempt.status);
export const now = () => new Date().toISOString();

export function enqueue(handle: WriteHandle, topic: Topic, attemptId: string): void {
  handle.run("INSERT INTO outbox (event_id, topic, attempt_id, created_at) VALUES (?, ?, ?, ?)", createId("event"), topic, attemptId, now());
}
/** False when somebody else has finished it. */
export const finish = (handle: WriteHandle, topic: Topic, attemptId: string) => handle.run("UPDATE outbox SET done_at = ? WHERE topic = ? AND attempt_id = ? AND done_at IS NULL", now(), topic, attemptId) > 0;
export const setTree = (handle: WriteHandle, attemptId: string, state: TreeRecord) => handle.run("UPDATE workspaces SET state = ? WHERE attempt_id = ?", state, attemptId);

/** A fence that no attempt of the project has had. `above`: one that was seen elsewhere. */
export function raiseFence(handle: WriteHandle, projectId: string, above?: number): number {
  return handle.get<{ last_fence: number }>(`
    INSERT INTO fences (project_id, last_fence) VALUES (?, ?) ON CONFLICT (project_id) DO UPDATE SET last_fence = ${above === undefined ? "last_fence + 1" : "max(last_fence, excluded.last_fence)"} RETURNING last_fence`,
  projectId, above ?? 1)!.last_fence;
}

/** Nobody writes there any more, or a person has said so. A check whose end nobody has written down could not be run. */
export function release(handle: WriteHandle, attemptId: string): void {
  handle.run("DELETE FROM leases WHERE attempt_id = ?", attemptId);
  handle.run("UPDATE receipts SET state = 'couldNotRun', ended_at = ?, content = ? WHERE state = 'running' AND result_id IN (SELECT result_id FROM results WHERE attempt_id = ?)", now(), JSON.stringify({ endedBy: "crash" }), attemptId);
}

/** What was used, as far as anybody knows it. */
export type Usage = Record<Exclude<Dimension, "attempts">, number | null>;

export const UNKNOWN_USE: Usage = { minutes: null, tokens: null };

/** What an end means for the attempt and its task. */
const ENDS = {
  finished: { status: "completed", step: "finish" }, failed: { status: "failed", step: "interrupt" }, limit: { status: "failed", step: "interrupt" },
  cancelled: { status: "cancelled", step: "giveBack" }, interrupted: { status: "interrupted", step: "interrupt" },
} as const satisfies Record<RunOutcome, { status: AttemptStatus; step: TaskStep }>;
const END_EVENTS: Record<RunOutcome, string> = { finished: "run.completed", failed: "run.failed", limit: "run.failed", cancelled: "run.cancelled", interrupted: "run.failed" };

/**
 * Ends a live attempt, and its run, if there was one: settles what was set aside
 * for it, and hands its task on. That fails when there is no room for another
 * attempt. The lease stays. `used` is null when nobody ever began.
 */
export function endAttemptRecord(handle: WriteHandle, { place: { attemptId }, attempt }: AttemptRecord, outcome: RunOutcome, used: Usage | null, reason: string | null = null): void {
  const { status, step } = ENDS[outcome];
  const endedAt = now();
  if (handle.run("UPDATE attempts SET status = ?, ended_at = ? WHERE attempt_id = ? AND status IN ('claimed', 'running')", status, endedAt, attemptId) !== 1) throw damaged();
  // One that never began has used nothing: that is known, and it does not count.
  const settled: Record<Dimension, number | null> = used === null ? NOTHING : { attempts: 1, ...used };
  for (const dimension of DIMENSIONS) {
    handle.run("UPDATE reservations SET state = ?, used = ? WHERE attempt_id = ? AND dimension = ?", settled[dimension] === null ? "unknown" : "settled", settled[dimension], attemptId, dimension);
  }
  const run = handle.get<{ run_id: string }>("UPDATE runs SET outcome = ?, reason = ?, ended_at = ? WHERE attempt_id = ? AND ended_at IS NULL RETURNING run_id", outcome, reason, endedAt, attemptId);
  if (run) settleOperations(handle, run.run_id, endedAt);
  if (run) writeRunEvent(handle, run.run_id, { key: "end", type: END_EVENTS[outcome], occurredAt: endedAt, payload: { outcome, reason } });
  const { task } = taskFor(handle, attempt!.taskId, null);
  const canGoOn = step === "finish" || (Boolean(task.content.limits) && shareOf(roomOf(task.content.limits!, task.spent)) !== null);
  writeState(handle, task, { ...task, state: stepFrom(task.state, canGoOn ? step : "exhaust"), stateVersion: task.stateVersion + 1 });
}

/** With its run, every open question is closed. A command that was let begin, and whose end nobody has written down, may have done anything or nothing. */
function settleOperations(handle: WriteHandle, runId: string, endedAt: string): void {
  handle.run("UPDATE operations SET state = 'dropped', ended_at = ? WHERE run_id = ? AND state IN ('waiting', 'approved')", endedAt, runId);
  for (const { operation_id: operationId } of handle.all<{ operation_id: string }>("UPDATE operations SET state = 'unknown', ended_at = ? WHERE run_id = ? AND state = 'running' RETURNING operation_id", endedAt, runId)) {
    writeRunEvent(handle, runId, { key: `${operationId}-end`, type: "tool.failed", occurredAt: endedAt, payload: { operationId, endedBy: "unknown" } });
  }
}

/** False when it was told before. The same key with another content is a fault. */
export function writeRunEvent(handle: WriteHandle, runId: string, { key, type, occurredAt, payload = {} }: HostEvent): boolean {
  const content = JSON.stringify(payload);
  const known = handle.get<{ type: string; payload: string }>("SELECT type, payload FROM run_events WHERE run_id = ? AND event_key = ?", runId, key);
  if (known) {
    if (known.type !== type || known.payload !== content) throw new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "The same event of a run was told in two ways." });
    return false;
  }
  handle.run(`
    INSERT INTO run_events (run_id, seq, event_key, type, occurred_at, recorded_at, payload)
    VALUES (?, (SELECT coalesce(max(seq), 0) + 1 FROM run_events WHERE run_id = ?), ?, ?, ?, ?, ?)`, runId, runId, key, type, occurredAt, now(), content);
  return true;
}

/** Writes an attempt down with all that belongs to it. Its work tree is made afterwards. */
export function writeClaim(handle: WriteHandle, { place, revision, taskId, fence, share, basis }: { place: TreePlace; taskId: StudioId<"task">; revision: number; fence: number; share: Amounts; basis: Basis }): void {
  const { attemptId, projectId, repository, path, prefix, branch } = place;
  handle.run(`
    INSERT INTO attempts (attempt_id, project_id, task_id, revision, number, fence, status, claimed_at, basis)
    VALUES (?, ?, ?, ?, (SELECT coalesce(max(number), 0) + 1 FROM attempts WHERE task_id = ?), ?, 'claimed', ?, ?)`, attemptId, projectId, taskId, revision, taskId, fence, now(), JSON.stringify(basis));
  for (const dimension of DIMENSIONS) handle.run("INSERT INTO reservations (attempt_id, dimension, reserved, state) VALUES (?, ?, ?, 'reserved')", attemptId, dimension, share[dimension]);
  writePlace(handle, { attemptId, projectId, repository, path, prefix, branch }, "making", null);
  enqueue(handle, "tree.make", attemptId);
}

/** `process` undefined: with no lease, as nobody can be writing there. */
export function writePlace(handle: WriteHandle, { attemptId, projectId, repository, path, prefix, branch }: TreePlace, state: TreeRecord, process: ProcessIdentity | null | undefined): void {
  handle.run("INSERT INTO workspaces (attempt_id, project_id, repository, path, prefix, branch, state) VALUES (?, ?, ?, ?, ?, ?, ?)", attemptId, projectId, repository, path, prefix, branch, state);
  if (process === undefined) return;
  const time = process && now();
  handle.run("INSERT INTO leases (attempt_id, project_id, process, renewed_at, expires_at) VALUES (?, ?, ?, ?, ?)", attemptId, projectId, process && JSON.stringify(process), time, time);
}

/** The attempts that keep another one of the project from being claimed. The checks of one that has ended do not. */
export const writersOf = (handle: ReadHandle, projectId: string): StudioId<"attempt">[] => handle.all<{ attempt_id: StudioId<"attempt"> }>("SELECT attempt_id FROM leases WHERE project_id = ? AND work = 'run' ORDER BY attempt_id", projectId).map(({ attempt_id: id }) => id);
