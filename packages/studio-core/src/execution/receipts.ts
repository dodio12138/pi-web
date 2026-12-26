// What was seen of the criteria of a task, for one result (M4-ADR-0060): how it
// is written down, and which of it counts now. The checks themselves are run in
// checks.ts.
//
// Only an exit code of 0, of a program that ended by itself and in time and left
// the files of the result as they are, is a pass. What an agent says, or has run itself, is never in here.

import { canonicalBytes } from "#protocol/canonical.ts";
import { createId, type StudioId } from "#protocol/ids.ts";
import { digestOf } from "#protocol/sha256.ts";
import type { TaskCriterion } from "#protocol/task.ts";
import { now } from "#execution/attempt-records.ts";
import type { ReadHandle, WriteHandle } from "#execution/database.ts";
import type { OperationResult } from "#execution/operations.ts";
import type { ProcessIdentity } from "#execution/processes.ts";
import type { RecordedResult } from "#execution/result-records.ts";
import { isSameContract } from "#execution/task-content.ts";
import type { CurrentTask } from "#execution/task-rules.ts";
import { damaged, revisionOf } from "#execution/tasks.ts";

/** Another way to check needs another number. */
export const RECEIPT_RULES = 1;
const MAX_NAMES = 100;
/** Of a longer list only the beginning is kept, and how many there are. */
export interface Names { count: number; names: string[] }
export const namesOf = (names: readonly string[]): Names => ({ count: names.length, names: names.slice(0, MAX_NAMES) });

/** What was looked at, and with what. */
export interface Subject {
  commit: string;
  tree: string;
  criterion: TaskCriterion;
  criterionDigest: string;
  taskRevision: number;
  lockDigest: string | null;
  rules: { receipt: number; policy: number; policyDigest: string };
  system: { platform: string; release: string; arch: string; node: string; /** Null when a person looked. */ git: string | null };
  /** Only for a command. */
  command?: {
    folder: string;
    environment: Record<string, string>;
    /** The file that was started, with what tells one version of it from another without asking it. Null when it was not found. */
    program: { path: string; sizeBytes: number; modifiedAt: string } | null;
    /** There while it ran, and not in the result: an attempt may have written these, too. */
    beside: { ignored: Names; submodules: Names; studioGone: Names };
  };
}
/** `crash`: nobody was there any more to see how it ended. `noFolder`: its directory is not in the result. */
export interface CommandOutcome extends Omit<OperationResult, "endedBy"> {
  endedBy: OperationResult["endedBy"] | "noFolder";
  /** The beginning and the end of what it printed, with the digest of just that. */
  output: string;
  outputDigest: string;
  /** Files of the result that were not as before when it had ended, by this check or by somebody who worked there. Null when that could not be seen. */
  changed: Names | null;
  /** Whether a file that the result has was changed or taken away meanwhile, so that something else may have been looked at. Files that came beside them do not count. True also when nobody could see it. */
  isAltered: boolean;
}
export type Outcome = CommandOutcome | { endedBy: "crash" } | { isThere: boolean } | { note: string | null };
export type ReceiptState = "running" | "passed" | "failed" | "couldNotRun";
export interface Receipt {
  receiptId: StudioId<"verification">;
  resultId: StudioId<"artifact">;
  criterionId: string;
  subject: Subject;
  state: ReceiptState;
  beganAt: string;
  endedAt: string | null;
  outcome: Outcome | null;
}

export const criterionDigest = (criterion: TaskCriterion): string => digestOf(canonicalBytes(criterion));
export const passes = ({ endedBy, exitCode, signal, isAltered }: Pick<CommandOutcome, "endedBy" | "exitCode" | "signal" | "isAltered">): Exclude<ReceiptState, "running"> =>
  (endedBy !== "itself" || exitCode === null || signal !== null ? "couldNotRun" : exitCode !== 0 ? "failed" : isAltered ? "couldNotRun" : "passed");

interface Row { receipt_id: StudioId<"verification">; result_id: StudioId<"artifact">; criterion_id: string; subject: string; state: ReceiptState; began_at: string; ended_at: string | null; content: string | null }
/** All that was ever seen of this very commit of the attempt, the oldest first. */
function receiptsOf(handle: ReadHandle, { attemptId, commit }: RecordedResult): Receipt[] {
  return handle.all<Row>("SELECT receipts.* FROM receipts JOIN results USING (result_id) WHERE attempt_id = ? AND commit_id = ? ORDER BY receipts.rowid", attemptId, commit).map((row) => {
    try {
      return {
        receiptId: row.receipt_id, resultId: row.result_id, criterionId: row.criterion_id, subject: JSON.parse(row.subject) as Subject, state: row.state, beganAt: row.began_at, endedAt: row.ended_at,
        outcome: row.content === null ? null : JSON.parse(row.content) as Outcome,
      };
    } catch (error) {
      throw damaged(error);
    }
  });
}

export interface CriterionStanding {
  criterion: TaskCriterion;
  /** `open`: nobody has looked yet, or nothing that was seen counts any more. */
  state: ReceiptState | "open";
  /** The newest that counts. */
  receipt: Receipt | null;
  /** How often it failed before that, for the very same files. */
  failedBefore: number;
  /** Receipts for this criterion that do not count: the task or the lock was another one. They stay readable. */
  outdated: Receipt[];
}
/** What is known of each criterion of the task, as it says now, for this result. The newest receipt that counts decides, whatever an older one says. */
export function standingsOf(handle: ReadHandle, result: RecordedResult, { taskId, revision, content }: CurrentTask): CriterionStanding[] {
  const receipts = receiptsOf(handle, result);
  const same = new Map<number, boolean>([[revision, true]]);
  const isOfContract = (other: number) => {
    if (!same.has(other)) same.set(other, isSameContract(revisionOf(handle, taskId, other), content));
    return same.get(other)!;
  };
  return content.criteria.map((criterion) => {
    const digest = criterionDigest(criterion);
    const own = receipts.filter(({ criterionId }) => criterionId === criterion.criterionId);
    const isCounting = ({ subject }: Receipt) => subject.criterionDigest === digest && subject.commit === result.commit && subject.tree === result.tree && subject.lockDigest === result.lockDigest && isOfContract(subject.taskRevision);
    const counting = own.filter(isCounting);
    const receipt = counting.at(-1) ?? null;
    return { criterion, state: receipt?.state ?? "open", receipt, failedBefore: counting.slice(0, -1).filter(({ state }) => state === "failed").length, outdated: own.filter((one) => !isCounting(one)) };
  });
}

/** Writes down that something is looked at, before it is. */
export function beginReceipt(handle: WriteHandle, { resultId }: RecordedResult, subject: Subject): StudioId<"verification"> {
  const receiptId = createId("verification");
  handle.run("INSERT INTO receipts (receipt_id, result_id, criterion_id, subject, began_at, state) VALUES (?, ?, ?, ?, ?, 'running')", receiptId, resultId, subject.criterion.criterionId, JSON.stringify(subject), now());
  return receiptId;
}
export const noteCheckProcess = (handle: WriteHandle, receiptId: string, process: ProcessIdentity) => handle.run("UPDATE receipts SET process = ? WHERE receipt_id = ? AND state = 'running'", JSON.stringify(process), receiptId);
/** False when somebody else has written down its end. */
export const endReceipt = (handle: WriteHandle, receiptId: string, state: Exclude<ReceiptState, "running">, outcome: Outcome): boolean =>
  handle.run("UPDATE receipts SET state = ?, ended_at = ?, content = ? WHERE receipt_id = ? AND state = 'running'", state, now(), JSON.stringify(outcome), receiptId) === 1;
