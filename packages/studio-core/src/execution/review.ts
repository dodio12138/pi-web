// What a person decides about the work of an attempt (M4-ADR-0062): accepting
// one result, sending it back, or taking up one that is there already. Whatever
// was shown before is proved again in the transaction that writes the decision.
// Nothing here changes a branch or a file of the person's.

import { StudioError, invalid } from "#protocol/errors.ts";
import type { StudioId } from "#protocol/ids.ts";
import { assertReader, hidden } from "#registry/projects.ts";
import { roomOf, shareOf } from "#execution/attempt-rules.ts";
import { attemptFor, now } from "#execution/attempt-records.ts";
import type { AttemptRequest } from "#execution/attempts.ts";
import { type MarkedChange, markedChanges } from "#execution/change-rules.ts";
import { anotherResult, assertInReview, isNote, underReview } from "#execution/checks.ts";
import { type ReadHandle, type WriteHandle, keptExecution } from "#execution/database.ts";
import { type CriterionStanding, standingsOf } from "#execution/receipts.ts";
import { type Decision, type RecordedResult, decisionsOf, keepCommit, repositoryWith, resultsOf } from "#execution/result-records.ts";
import { noResult } from "#execution/results.ts";
import { type ArtifactKind, type CurrentTask, type TaskState, lacksOf, stateOf, stepFrom, waitsOf } from "#execution/task-rules.ts";
import { type Dependent, type ListedTask, assertPerson, changedMeanwhile, dependentsAfter, listed, taskFor, writeState } from "#execution/tasks.ts";
import type { TreePlace } from "#execution/work-tree.ts";

function write(handle: WriteHandle, { taskId, revision }: CurrentTask, attemptId: string, resultId: string | null, decision: Decision["decision"], content: object): void {
  handle.run("INSERT INTO decisions (task_id, revision, attempt_id, result_id, decision, author, decided_at, content) VALUES (?, ?, ?, ?, ?, 'human', ?, ?)", taskId, revision, attemptId, resultId, decision, now(), JSON.stringify(content));
}

/** What an accepted result has for other tasks. A decision, a build or a document as such is nothing that Studio could recognise. */
const artifactsOf = (standings: readonly CriterionStanding[]): ArtifactKind[] => ["patch", "fileTree", ...(standings.some(({ criterion }) => criterion.kind === "command") ? ["testReport" as const] : [])];

/** `criteria`: not every criterion has passed. `outside`: it changes what the task does not allow. */
export type NotAcceptable = "criteria" | "outside";
export interface Review {
  task: ListedTask;
  /** The last one; null when nobody has made one. */
  result: RecordedResult | null;
  standings: CriterionStanding[];
  /** What the task, as it says now, does not allow. */
  outside: MarkedChange[];
  /** What keeps the result from being accepted, besides the state of the task. */
  obstacles: NotAcceptable[];
  /** Whether the limits leave room for another attempt. */
  hasRoom: boolean;
  decisions: Decision[];
}
export const outsideOf = (result: RecordedResult, { content }: CurrentTask) => markedChanges(result, content).filter(({ marks }) => marks.includes("outside"));
export const obstaclesOf = (standings: readonly CriterionStanding[], outside: readonly MarkedChange[], { content }: CurrentTask): NotAcceptable[] =>
  [...(standings.every(({ state }) => state === "passed") && lacksOf(content).length === 0 ? [] : ["criteria" as const]), ...(outside.length > 0 ? ["outside" as const] : [])];
const hasRoom = ({ content: { limits }, spent }: CurrentTask) => Boolean(limits) && shareOf(roomOf(limits!, spent)) !== null;

/** Everything that is known about the work of an attempt, whatever has become of its task. Reads the database and nothing else. */
export async function readReview({ studioRoot, projectId, attemptId }: AttemptRequest): Promise<Review> {
  await assertReader(studioRoot, projectId);
  const found = await keptExecution.read(studioRoot, (handle): Review => {
    const { attempt } = attemptFor(handle, attemptId, projectId);
    if (!attempt) throw hidden();
    const { task, tasks } = taskFor(handle, attempt.taskId, projectId);
    const result = resultsOf(handle, attemptId).at(-1) ?? null;
    const standings = result ? standingsOf(handle, result, task) : [];
    const outside = result ? outsideOf(result, task) : [];
    return { task: listed(task, tasks), result, standings, outside, obstacles: result ? obstaclesOf(standings, outside, task) : ["criteria"], hasRoom: hasRoom(task), decisions: decisionsOf(handle, task.taskId) };
  });
  if (!found) throw hidden();
  return found;
}

export interface DecideOptions extends AttemptRequest {
  by: "human";
  /** Of the task, as the person has seen it. */
  revision: number;
  /** Of the result that the person was shown. */
  digest: string;
  apply?: boolean;
}
export interface Deciding {
  /** `refused`: `obstacles` says why. */
  status: "changed" | "refused";
  isWritten: boolean;
  task: ListedTask;
  previous: TaskState;
  result: RecordedResult | null;
  standings: CriterionStanding[];
  obstacles: NotAcceptable[];
  outside: MarkedChange[];
  /** Tasks that name this one, and what this does to them. */
  dependents: Dependent[];
}

interface Shown { place: TreePlace; task: CurrentTask; tasks: ReadonlyMap<string, CurrentTask>; result: RecordedResult | null; standings: CriterionStanding[] }
/** Decides, and with `apply` writes what was decided in the same transaction as it is proved. */
async function decide({ studioRoot, projectId, by, apply = false }: Pick<DecideOptions, "studioRoot" | "projectId" | "by" | "apply">, look: (handle: ReadHandle) => Shown, choose: (shown: Shown) => { state: Parameters<typeof stepFrom>[1]; obstacles?: NotAcceptable[]; outside?: MarkedChange[]; accepted?: CurrentTask["accepted"]; note?: (handle: WriteHandle) => void }): Promise<Deciding> {
  assertPerson(by);
  await assertReader(studioRoot, projectId);
  const work = (handle: ReadHandle) => {
    const shown = look(handle);
    const { task, tasks, result, standings } = shown;
    const { state: step, obstacles = [], outside = [], accepted = null, note } = choose(shown);
    const next: CurrentTask = { ...task, state: stepFrom(task.state, step)!, stateVersion: task.stateVersion + 1, accepted };
    const answer: Deciding = { status: obstacles.length > 0 ? "refused" : "changed", isWritten: false, task: listed(next, tasks), previous: stateOf(task, tasks), result, standings, obstacles, outside, dependents: dependentsAfter(tasks, task.taskId, next) };
    return { shown, next, note, answer: obstacles.length > 0 ? { ...answer, task: listed(task, tasks), dependents: [] } : answer };
  };
  const first = await keptExecution.read(studioRoot, work);
  if (!first) throw hidden();
  const { answer, shown: { place, result } } = first;
  if (!apply || answer.status === "refused") return answer;
  // Outside of the transaction, because Git is asked. A commit that is there now, and has a name, stays.
  if (result) await keepCommit(await repositoryWith(studioRoot, place, result.commit), result.attemptId, result.commit);
  return keptExecution.change(studioRoot, (handle) => {
    const again = work(handle);
    if (again.answer.status === "refused") return again.answer;
    writeState(handle, again.shown.task, again.next);
    again.note?.(handle);
    return { ...again.answer, isWritten: true };
  });
}

/** Accepts a result, for a person, when every criterion of the task has passed for exactly this one and it changes nothing that the task does not allow. There is no way round either: the task has to say something else then. */
export function acceptResult({ attemptId, revision, digest, ...options }: DecideOptions): Promise<Deciding> {
  return decide(options, (handle) => {
    const { record, result, standings } = underReview(handle, { attemptId, projectId: options.projectId });
    return { ...taskAt(handle, record.attempt!.taskId, options.projectId, revision), place: record.place, result: shownResult(result, digest), standings };
  }, ({ task, result, standings }) => {
    const outside = outsideOf(result!, task);
    const { commit, tree, resultId } = result!;
    const artifacts = artifactsOf(standings);
    return {
      state: "accept", outside, obstacles: obstaclesOf(standings, outside, task), accepted: { resultId, commit, artifacts },
      note: (handle) => write(handle, task, attemptId, resultId, "accepted", { digest, commit, tree, artifacts, receipts: standings.map(({ receipt }) => receipt!.receiptId) }),
    };
  });
}

export interface SendBackOptions extends Omit<DecideOptions, "digest"> {
  /** What is missing or wrong, in the person's own words. The next attempt is told exactly this. */
  note: string;
  /** The next attempt begins from this result. Without it, from the person's commit, and with none of this work. */
  goesOn: boolean;
  /** Needed when there is a result. */
  digest?: string;
}
/** Sends the work of the last attempt back, for a person. The task is ready again, or has failed when its limits leave no room. Results and receipts stay. */
export async function sendBack({ attemptId, revision, digest, note, goesOn, ...options }: SendBackOptions): Promise<Deciding> {
  if (!isNote(note) || typeof goesOn !== "boolean") throw invalid([{ pointer: isNote(note) ? "/goesOn" : "/note", rule: "answer.invalid" }], "SendBack");
  return decide(options, (handle) => {
    const { place, attempt } = attemptFor(handle, attemptId, options.projectId);
    if (!attempt) throw hidden();
    const { task, tasks } = taskAt(handle, attempt.taskId, options.projectId, revision);
    assertInReview(handle, attempt, task);
    const last = resultsOf(handle, attemptId).at(-1) ?? null;
    if (!last && goesOn) throw noResult();
    return { place, task, tasks, result: last && shownResult(last, digest), standings: last ? standingsOf(handle, last, task) : [] };
  }, ({ task, result }) => ({
    outside: result ? outsideOf(result, task) : [],
    state: hasRoom(task) ? "sendBack" : "sendBackLast",
    note: (handle) => write(handle, task, attemptId, result?.resultId ?? null, "sentBack", { note, goesOn }),
  }));
}

/** Puts the last attempt's result before the person again, for the task as it says now: after another contract was agreed to, or when the run had not ended by itself. No new attempt is needed for that. */
export function takeUpResult({ attemptId, revision, digest, ...options }: DecideOptions): Promise<Deciding> {
  return decide(options, (handle) => {
    const { place, attempt } = attemptFor(handle, attemptId, options.projectId);
    if (!attempt) throw hidden();
    const { task, tasks } = taskAt(handle, attempt.taskId, options.projectId, revision);
    const last = resultsOf(handle, attemptId).at(-1);
    if (!last) throw noResult();
    if (handle.get("SELECT 1 FROM attempts WHERE task_id = ? AND number > ? AND started_at IS NOT NULL", task.taskId, attempt.number)) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "attempt.notLast" }] }, { message: "There was another attempt at this task since. Only the last one can be taken up." });
    if (waitsOf(task, tasks).length > 0) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "task.waits" }] }, { message: "This task waits for others first. See: studio task show" });
    return { place, task, tasks, result: shownResult(last, digest), standings: standingsOf(handle, last, task) };
  }, () => ({ state: "takeUp" }));
}

function taskAt(handle: ReadHandle, taskId: string, projectId: StudioId<"project"> | null, revision: number) {
  const found = taskFor(handle, taskId, projectId);
  if (found.task.revision !== revision) throw changedMeanwhile();
  return found;
}
function shownResult(result: RecordedResult, digest: string | undefined): RecordedResult {
  if (result.digest !== digest) throw anotherResult();
  return result;
}
