// The commands of a run in the ledger (M4-ADR-0056): one row for each, from the
// question to its end. A person answers here, and the runner asks, begins and
// ends here. Nothing is started in this file.
//
// The words of a command are the model's own and may hold anything, so no error
// and no event repeats them.

import { StudioError, invalid } from "#protocol/errors.ts";
import { createId, isId, type StudioId } from "#protocol/ids.ts";
import { assertReader, hidden } from "#registry/projects.ts";
import { attemptFor, isLive, now, writeRunEvent } from "#execution/attempt-records.ts";
import { type Report, asRunner, runIdOf } from "#execution/attempts.ts";
import { type CommandRule, type Mark, type Operation, operationDigest } from "#execution/command-rules.ts";
import { type ReadHandle, type WriteHandle, keptExecution } from "#execution/database.ts";
import type { ProcessIdentity } from "#execution/processes.ts";
import { assertPerson, damaged, taskFor } from "#execution/tasks.ts";

/** `run`: also for the very same operation later in this run. */
export const ANSWERS = ["once", "run", "no"] as const;
export type Answer = (typeof ANSWERS)[number];
/**
 * `dropped`: it was not run, and never will be, whatever was answered.
 * `unknown`: it was let begin, and nobody knows whether and how far it ran.
 */
export type OperationState = "waiting" | "approved" | "denied" | "dropped" | "running" | "ended" | "unknown";

export interface OperationResult {
  exitCode: number | null;
  signal: string | null;
  /** `itself`; `time`: its time was over; `stopped`: the run was stopped; `notStarted`: there is no such program, or the like. */
  endedBy: "itself" | "time" | "stopped" | "notStarted";
  milliseconds: number;
  outputBytes: number;
  /** Processes that it left behind, and that were ended. */
  left: number;
  /** Of these, those that could not be ended. Null when the system did not say which there are. */
  remaining: number | null;
  /** Others that work in the attempt's folder. They may be a person's own, so they were left alone. */
  others: number;
  /** What is not as before in the person's repository, by name. The person may have done it. */
  repository: string[];
}

export interface CommandRecord {
  operationId: StudioId<"operation">;
  runId: StudioId<"run">;
  attemptId: StudioId<"attempt">;
  projectId: StudioId<"project">;
  taskId: StudioId<"task">;
  operation: Operation;
  /** Of the operation. Whoever answers says which one they have seen. */
  digest: string;
  rule: CommandRule;
  marks: Mark[];
  askedAt: string;
  state: OperationState;
  answer: Answer | null;
  /** A person's words for the model. */
  note: string | null;
  answeredAt: string | null;
  takenBackAt: string | null;
  allowedBy: StudioId<"operation"> | null;
  beganAt: string | null;
  endedAt: string | null;
  result: OperationResult | null;
  /** When the runner was last heard. One that is silent for long may be gone, and then nothing is run. */
  heardAt: string | null;
  isOverdue: boolean;
}
interface Row {
  operation_id: StudioId<"operation">; run_id: StudioId<"run">; attempt_id: StudioId<"attempt">; project_id: StudioId<"project">; task_id: StudioId<"task">; content: string; digest: string; rule: CommandRule; marks: string;
  asked_at: string; state: OperationState; answer: Answer | null; note: string | null; answered_at: string | null; taken_back_at: string | null; allowed_by: StudioId<"operation"> | null;
  began_at: string | null; ended_at: string | null; result: string | null; renewed_at: string | null; expires_at: string | null;
}
/** The commands that `condition` names, the oldest first. */
export function commandRecords(handle: ReadHandle, condition: string, ...params: string[]): CommandRecord[] {
  return handle.all<Row>(`
    SELECT operations.*, attempts.attempt_id, attempts.project_id, attempts.task_id, renewed_at, expires_at
    FROM operations JOIN runs USING (run_id) JOIN attempts USING (attempt_id) LEFT JOIN leases USING (attempt_id) WHERE ${condition} ORDER BY operations.rowid`, ...params).map((row) => {
    try {
      const operation = JSON.parse(row.content) as Operation;
      if (operationDigest(operation) !== row.digest) throw damaged();
      return {
        operationId: row.operation_id, runId: row.run_id, attemptId: row.attempt_id, projectId: row.project_id, taskId: row.task_id, operation, digest: row.digest, rule: row.rule, marks: JSON.parse(row.marks) as Mark[],
        askedAt: row.asked_at, state: row.state, answer: row.answer, note: row.note, answeredAt: row.answered_at, takenBackAt: row.taken_back_at, allowedBy: row.allowed_by, beganAt: row.began_at, endedAt: row.ended_at,
        result: row.result === null ? null : JSON.parse(row.result) as OperationResult, heardAt: row.renewed_at, isOverdue: row.expires_at !== null && row.expires_at < now(),
      };
    } catch (error) {
      throw damaged(error);
    }
  });
}

/** Whether its run still goes on, and nobody has asked to stop it. */
export const isOpen = (handle: ReadHandle, { attemptId }: CommandRecord) => isLive(attemptFor(handle, attemptId, null)) && !handle.get("SELECT 1 FROM stop_requests WHERE attempt_id = ?", attemptId);

export interface ApprovalRequest {
  studioRoot: string;
  /** For whom, as for a task. `null` is the owner of the Studio. */
  projectId: StudioId<"project"> | null;
  operationId: StudioId<"operation">;
}
/** Who may see a command: whoever may see its attempt. */
function commandFor(handle: ReadHandle, { operationId, projectId }: Omit<ApprovalRequest, "studioRoot">): CommandRecord {
  const [found] = isId("operation", operationId) ? commandRecords(handle, "operation_id = ?", operationId) : [];
  if (!found) throw hidden();
  attemptFor(handle, found.attemptId, projectId);
  return found;
}

export const waitingCommands = (handle: ReadHandle, projectId: StudioId<"project"> | null) => commandRecords(handle, "operations.state = 'waiting' AND (? = '' OR attempts.project_id = ?)", projectId ?? "", projectId ?? "");
/** What waits for a person, the oldest first. Reads the database and nothing else, so it can be asked for again and again. */
export async function listApprovals({ studioRoot, projectId }: Omit<ApprovalRequest, "operationId">): Promise<CommandRecord[]> {
  await assertReader(studioRoot, projectId);
  return await keptExecution.read(studioRoot, (handle) => waitingCommands(handle, projectId).filter((one) => isOpen(handle, one))) ?? [];
}
export async function readApproval({ studioRoot, ...request }: ApprovalRequest): Promise<CommandRecord> {
  await assertReader(studioRoot, request.projectId);
  const found = await keptExecution.read(studioRoot, (handle) => commandFor(handle, request));
  if (!found) throw hidden();
  return found;
}

export interface AnswerOptions extends ApprovalRequest {
  /** Of the operation that the person was shown. */
  digest: string;
  answer: Answer;
  /** For the model, in the person's own words. */
  note?: string;
  by: "human";
  apply?: boolean;
}
export interface Answering {
  /** `unchanged`: this was the answer before. `late`: there is another answer, or nobody waits for one any more. `refused`: it can only be allowed once. */
  status: "changed" | "unchanged" | "late" | "refused";
  isWritten: boolean;
  command: CommandRecord;
}
const MAX_NOTE = 2000;

/** Answers for a person. The first answer counts. */
export async function answerApproval({ studioRoot, digest, answer, note, by, apply = false, ...request }: AnswerOptions): Promise<Answering> {
  assertPerson(by);
  if (!ANSWERS.includes(answer) || (note !== undefined && (typeof note !== "string" || note.trim() === "" || note.length > MAX_NOTE || note.includes("\0") || !note.isWellFormed()))) throw invalid([{ pointer: "", rule: "answer.invalid" }], "Answer");
  await assertReader(studioRoot, request.projectId);
  const decided = (handle: ReadHandle): Answering => {
    const command = commandFor(handle, request);
    if (command.digest !== digest) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "approval.anotherOperation" }] }, { message: "This is not the command that you were shown. Look at it again." });
    const status = command.state !== "waiting" || !isOpen(handle, command) ? (command.answer === answer && command.note === (note ?? null) ? "unchanged" : "late") : answer === "run" && command.marks.length > 0 ? "refused" : "changed";
    return { status, isWritten: false, command };
  };
  const first = await keptExecution.read(studioRoot, decided);
  if (!first) throw hidden();
  if (!apply || first.status !== "changed") return first;
  return keptExecution.change(studioRoot, (handle) => {
    const { status, command } = decided(handle);
    if (status !== "changed") return { status, isWritten: false, command };
    const { operationId, runId } = command;
    const answeredAt = now();
    handle.run("UPDATE operations SET state = ?, answer = ?, note = ?, answered_at = ? WHERE operation_id = ? AND state = 'waiting'", answer === "no" ? "denied" : "approved", answer, note ?? null, answeredAt, operationId);
    writeRunEvent(handle, runId, { key: `${operationId}-answer`, type: answer === "no" ? "studio.run/denied" : "tool.approved", occurredAt: answeredAt, payload: { operationId, answer } });
    return { status, isWritten: true, command: commandFor(handle, request) };
  });
}

/** Takes back what was allowed for the rest of a run. A command that has begun goes on; stopping the run ends it. */
export async function takeBackApproval({ studioRoot, by, apply = false, ...request }: ApprovalRequest & { by: "human"; apply?: boolean }): Promise<{ status: "changed" | "unchanged"; isWritten: boolean; command: CommandRecord }> {
  assertPerson(by);
  await assertReader(studioRoot, request.projectId);
  const found = await keptExecution.read(studioRoot, (handle) => commandFor(handle, request));
  if (!found) throw hidden();
  if (found.answer !== "run" || found.takenBackAt !== null) return { status: "unchanged", isWritten: false, command: found };
  if (!apply) return { status: "changed", isWritten: false, command: found };
  return keptExecution.change(studioRoot, (handle) => {
    const takenBackAt = now();
    if (handle.run("UPDATE operations SET taken_back_at = ? WHERE operation_id = ? AND taken_back_at IS NULL", takenBackAt, request.operationId) > 0) {
      writeRunEvent(handle, found.runId, { key: `${request.operationId}-back`, type: "studio.run/takenBack", occurredAt: takenBackAt, payload: { operationId: request.operationId } });
    }
    return { status: "changed" as const, isWritten: true, command: commandFor(handle, request) };
  });
}

// What the runner of the attempt writes down and asks for.

export interface Wanted { operation: Operation; digest: string; rule: CommandRule; marks: Mark[]; callId: string }
function insert(handle: WriteHandle, attemptId: string, { operation, digest, rule, marks, callId }: Wanted, state: "waiting" | "running", allowedBy: string | null): StudioId<"operation"> {
  const operationId = createId("operation");
  const at = now();
  handle.run(
    "INSERT INTO operations (operation_id, run_id, call_id, content, digest, rule, marks, asked_at, state, began_at, allowed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    operationId, runIdOf(handle, attemptId), callId, JSON.stringify(operation), digest, rule, JSON.stringify(marks), at, state, state === "running" ? at : null, allowedBy,
  );
  return operationId;
}
/** Asks a person. */
export async function askForOperation({ wanted, ...report }: Report & { wanted: Wanted }): Promise<StudioId<"operation"> | null> {
  const done = await asRunner(report, "ask", (handle) => {
    const operationId = insert(handle, report.attemptId, wanted, "waiting", null);
    writeRunEvent(handle, runIdOf(handle, report.attemptId), { key: `${operationId}-ask`, type: "run.paused", occurredAt: now(), payload: { operationId } });
    return operationId;
  });
  return done.heard === "late" ? null : done.value;
}
/** What has been answered until now. Null when the attempt is not the runner's any more. */
export const hearAnswer = ({ studioRoot }: Report, operationId: string): Promise<Pick<CommandRecord, "state" | "note"> | null> =>
  keptExecution.read(studioRoot, (handle) => handle.get<Pick<CommandRecord, "state" | "note">>("SELECT state, note FROM operations WHERE operation_id = ?", operationId) ?? null);
const ALLOWED = "SELECT operation_id, digest FROM operations WHERE run_id = ? AND answer = 'run' AND taken_back_at IS NULL";
/** What a person has allowed for the rest of the run: the digests, each with the command by which that was. */
export async function allowedForRun({ studioRoot, attemptId }: Report): Promise<Map<string, StudioId<"operation">>> {
  const rows = await keptExecution.read(studioRoot, (handle) => handle.all<{ operation_id: StudioId<"operation">; digest: string }>(ALLOWED, runIdOf(handle, attemptId))) ?? [];
  return new Map(rows.map(({ operation_id: id, digest }) => [digest, id]));
}
/**
 * Lets a command begin, in one transaction with using up what allows it: nobody
 * has asked to stop, the task is at the revision that it was, the policy is the
 * one of the run, and the answer is for exactly this. Gives the operation as it
 * is written down, which is what has to be started; null when any of this is
 * not so. `asked`: the question that was answered.
 */
export async function beginOperation({ wanted, asked, allowedBy, ...report }: Report & { wanted: Wanted; asked: StudioId<"operation"> | null; allowedBy: StudioId<"operation"> | null }): Promise<{ operationId: StudioId<"operation">; operation: Operation } | null> {
  const { attemptId } = report;
  const { operation, digest, rule } = wanted;
  const done = await asRunner(report, "command", (handle, { attempt }) => {
    const runId = runIdOf(handle, attemptId);
    const { policy } = JSON.parse(handle.get<{ profile: string }>("SELECT profile FROM runs WHERE run_id = ?", runId)!.profile) as { policy?: string };
    const { revision } = taskFor(handle, attempt!.taskId, null).task;
    if (handle.get("SELECT 1 FROM stop_requests WHERE attempt_id = ?", attemptId) || policy !== operation.policy || revision !== operation.taskRevision || operationDigest(operation) !== digest) return null;
    let operationId = asked;
    if (asked !== null) {
      // Used up here: the second one finds it in another state.
      if (handle.run("UPDATE operations SET state = 'running', began_at = ? WHERE operation_id = ? AND run_id = ? AND state = 'approved' AND digest = ?", now(), asked, runId, digest) !== 1) return null;
    } else {
      const isAllowed = rule === "check" || (rule === "allowedForRun" && handle.all<{ operation_id: string; digest: string }>(ALLOWED, runId).some((one) => one.operation_id === allowedBy && one.digest === digest));
      if (!isAllowed) return null;
      operationId = insert(handle, attemptId, wanted, "running", allowedBy);
    }
    const [command] = commandRecords(handle, "operation_id = ?", operationId!);
    writeRunEvent(handle, runId, { key: `${operationId}-begin`, type: "tool.started", occurredAt: command.beganAt!, payload: { operationId, rule: command.rule } });
    return { operationId: command.operationId, operation: command.operation };
  });
  return done.heard === "late" ? null : done.value;
}
/** Says which process it is, so that it is found when the runner is not there any more. */
export async function noteProcess({ operationId, process, ...report }: Report & { operationId: StudioId<"operation">; process: ProcessIdentity }): Promise<void> {
  await asRunner(report, "process", (handle) => handle.run("UPDATE operations SET process = ? WHERE operation_id = ?", JSON.stringify(process), operationId));
}
/** It was not run, although it could have been. */
export async function dropOperation({ operationId, ...report }: Report & { operationId: StudioId<"operation"> }): Promise<void> {
  await asRunner(report, "drop", (handle) => handle.run("UPDATE operations SET state = 'dropped', began_at = NULL, ended_at = ? WHERE operation_id = ? AND state IN ('waiting', 'approved', 'running')", now(), operationId));
}
export async function endOperation({ operationId, result, ...report }: Report & { operationId: StudioId<"operation">; result: OperationResult }): Promise<void> {
  await asRunner(report, "commandEnd", (handle) => {
    const endedAt = now();
    handle.run("UPDATE operations SET state = 'ended', ended_at = ?, result = ? WHERE operation_id = ?", endedAt, JSON.stringify(result), operationId);
    const { exitCode, endedBy, left, repository } = result;
    writeRunEvent(handle, runIdOf(handle, report.attemptId), { key: `${operationId}-end`, type: exitCode === 0 && endedBy === "itself" ? "tool.completed" : "tool.failed", occurredAt: endedAt, payload: { operationId, exitCode, endedBy, left, repositoryChanges: repository.length } });
  });
}
