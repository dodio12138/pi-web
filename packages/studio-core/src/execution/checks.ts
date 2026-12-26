// Studio's own checks of a result (M4-ADR-0060). A person starts them; what an
// agent has run itself counts for nothing. They run in the work tree of the
// attempt, once it is proved that it holds the result and nothing else but what
// Git ignores, and that is proved again after each of them. Nothing is installed.
//
// While they run, this process holds the attempt's lease, so nobody else begins
// there, and after a kill it is known that something may still be running.

import { access, constants, realpath, stat } from "node:fs/promises";
import { arch, platform, release as systemRelease } from "node:os";
import { join, relative, sep } from "node:path";
import { StudioError, invalid } from "#protocol/errors.ts";
import { blobDigest } from "#protocol/digest.ts";
import type { TaskCriterion } from "#protocol/task.ts";
import { withStudioLock } from "#project/write-lock.ts";
import { assertReader, hidden } from "#registry/projects.ts";
import { statOrNull } from "#storage/files.ts";
import { type AttemptRecord, attemptFor, now, release } from "#execution/attempt-records.ts";
import { type Attempt, type AttemptRequest, attemptOf, observe } from "#execution/attempts.ts";
import { COMMAND_POLICY, COMMAND_POLICY_DIGEST, commandEnvironment } from "#execution/command-rules.ts";
import { watchCommand } from "#execution/commands.ts";
import type { Content } from "#execution/content.ts";
import { type ReadHandle, type WriteHandle, keptExecution } from "#execution/database.ts";
import { assertVersion, changedNames, git, repositoryState } from "#execution/git.ts";
import { ATTEMPT_VARIABLE, type ProcessIdentity, identityOf } from "#execution/processes.ts";
import { startCommand } from "#execution/programs.ts";
import { type CommandOutcome, type CriterionStanding, type Names, RECEIPT_RULES, type Subject, beginReceipt, criterionDigest, endReceipt, namesOf, noteCheckProcess, passes, standingsOf } from "#execution/receipts.ts";
import { type RecordedResult, contentAt, repositoryWith, resultsOf } from "#execution/result-records.ts";
import { type NoResult, closedAttempt, noResult } from "#execution/results.ts";
import type { CurrentTask } from "#execution/task-rules.ts";
import { assertPerson, changedMeanwhile, taskFor } from "#execution/tasks.ts";

/** What of an attempt is decided about: the last result of the last attempt at a task that waits for that. */
export interface UnderReview { record: AttemptRecord; task: CurrentTask; result: RecordedResult; standings: CriterionStanding[] }
/** Fails when the task is not in review, or this is not its last attempt, or nobody has made a result of it. */
export function underReview(handle: ReadHandle, { attemptId, projectId }: Pick<AttemptRequest, "attemptId" | "projectId">): UnderReview {
  const record = attemptFor(handle, attemptId, projectId);
  if (!record.attempt) throw hidden();
  const { task } = taskFor(handle, record.attempt.taskId, projectId);
  assertInReview(handle, record.attempt, task);
  const result = resultsOf(handle, attemptId).at(-1);
  if (!result) throw noResult();
  return { record, task, result, standings: standingsOf(handle, result, task) };
}
export function assertInReview(handle: ReadHandle, { number }: NonNullable<AttemptRecord["attempt"]>, { taskId, state }: CurrentTask): void {
  if (state !== "review") throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "task.notInReview" }] }, { message: `This task is ${state}. Only the work of one in review is checked, accepted or sent back.` });
  if (handle.get("SELECT 1 FROM attempts WHERE task_id = ? AND number > ? AND started_at IS NOT NULL", taskId, number)) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "attempt.notLast" }] }, { message: "There was another attempt at this task since. Only the last one is decided about." });
}

/**
 * - `otherTree`: the work tree holds something else than the result by now; see `different`. A new result can be made of it.
 * - `lock`: the result has another project.lock.yaml than the one whose resources are there, so a check would prove nothing about it.
 */
export type NoCheck = Exclude<NoResult, "problems" | "tooMany"> | "otherTree" | "lock";
export interface Checking {
  /** `planned`: a preview. `nothing`: every criterion that Studio can check has passed. `stopped`: not all of them were run, because somebody wanted it to stop, something had changed, or one of them left the work tree otherwise. */
  status: "planned" | "done" | "nothing" | "stopped" | "refused";
  isWritten: boolean;
  why: NoCheck | null;
  attempt: Attempt;
  result: RecordedResult;
  /** Those that were, or would be, looked at now, in this order. */
  chosen: string[];
  /** Everything that is known now, those for a person included. */
  standings: CriterionStanding[];
  /** What is not as in the result. */
  different: Names;
  /** What stands beside the result while it is checked. */
  beside: NonNullable<Subject["command"]>["beside"] | null;
}

export interface CheckOptions extends AttemptRequest {
  by: "human";
  /** Of the result that the person has seen. */
  digest: string;
  /** The task as the person has agreed to its commands. Without it, as it is now. */
  revision?: number;
  /** Their names. Without it all that have not passed yet. */
  criteria?: readonly string[];
  apply?: boolean;
  /** Aborted when it is to stop. The one that runs is ended, and could not be run. */
  signal?: AbortSignal;
}

/** The file that a command starts, found as the system finds it. */
async function programOf([program]: readonly string[], folder: string, { PATH = "" }: Record<string, string>): Promise<NonNullable<Subject["command"]>["program"]> {
  for (const path of program.includes("/") ? [join(program.startsWith("/") ? "/" : folder, program)] : PATH.split(":").map((directory) => join(directory, program))) {
    try {
      await access(path, constants.X_OK);
      const real = await realpath(path);
      const { size, mtime } = await stat(real);
      return { path: real, sizeBytes: size, modifiedAt: mtime.toISOString() };
    } catch {
      // Not there.
    }
  }
  return null;
}
/** Where a check runs: a folder of the project, and not what a link shows in its place. */
async function folderOf(root: string, directory = ""): Promise<string | null> {
  const [top, folder] = await Promise.all([root, join(root, directory)].map((path) => realpath(path).catch(() => null)));
  if (!top || !folder || !(await statOrNull(folder).catch(() => null))?.isDirectory()) return null;
  const below = relative(top, folder);
  return below === ".." || below.startsWith(`..${sep}`) ? null : folder;
}
/** Whether the result has an ordinary file of this name. */
async function hasFile(directory: string, { tree, prefix }: RecordedResult, path: string): Promise<boolean> {
  return (await git(directory, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", tree, "--", `${prefix}${path}`])).split("\0").some((entry) => entry.startsWith("100") && entry.slice(entry.indexOf("\t") + 1) === `${prefix}${path}`);
}

const isResult = (content: Content, { tree }: RecordedResult) => content.tree === tree && content.problems.length === 0;
const differenceOf = ({ problems, different }: Content) => namesOf([...new Set([...problems.map(({ path }) => path), ...different])]);

/** Looks at the criteria of a task for the result of an attempt: runs the commands, and looks for the files. What only a person can say is left to `judgeCriterion`. */
export async function checkResult({ studioRoot, projectId, attemptId, by, digest, revision, criteria, apply = false, signal = new AbortController().signal }: CheckOptions): Promise<Checking> {
  assertPerson(by);
  await assertReader(studioRoot, projectId);
  const read = async () => {
    const found = await keptExecution.read(studioRoot, (handle) => underReview(handle, { attemptId, projectId }));
    if (!found) throw hidden();
    if (found.result.digest !== digest) throw anotherResult();
    if (revision !== undefined && found.task.revision !== revision) throw changedMeanwhile();
    return found;
  };
  const first = await read();
  const { result, task } = first;
  if (criteria?.some((name) => !task.content.criteria.some(({ criterionId, kind }) => criterionId === name && kind !== "manual"))) throw invalid([{ pointer: "/criteria", rule: "criterion.notForStudio" }], "Check");
  const chosen = first.standings.filter(({ criterion, state }) => criterion.kind !== "manual" && (criteria ? criteria.includes(criterion.criterionId) : state !== "passed")).map(({ criterion }) => criterion);
  const answer = async (status: Checking["status"], more: Partial<Checking> = {}): Promise<Checking> => {
    const { record, standings } = apply ? await read() : first;
    return { status, isWritten: false, why: null, attempt: attemptOf((await observe([record]))[0]), result, chosen: chosen.map(({ criterionId }) => criterionId), standings, different: namesOf([]), beside: null, ...more };
  };
  if (chosen.length === 0) return answer("nothing");

  const version = await assertVersion("/");
  const common = { commit: result.commit, tree: result.tree, taskRevision: task.revision, lockDigest: result.lockDigest };
  const subjectOf = (criterion: TaskCriterion, command?: Subject["command"]): Subject => ({
    ...common, criterion, criterionDigest: criterionDigest(criterion), ...madeWith(version), ...(command ? { command } : {}),
  });
  /** Writes something down, unless the person was shown something else than there is now. */
  const write = <T>(work: (handle: WriteHandle, found: UnderReview) => T) => keptExecution.change(studioRoot, (handle) => {
    const found = underReview(handle, { attemptId, projectId });
    return found.result.digest === digest && found.task.revision === task.revision ? { value: work(handle, found) } : null;
  });

  const commands = chosen.filter((criterion) => criterion.kind === "command");
  const lookForFiles = async () => {
    const directory = await repositoryWith(studioRoot, first.record.place, result.commit);
    for (const criterion of chosen) {
      if (criterion.kind !== "file") continue;
      const isThere = await hasFile(directory, result, criterion.path);
      if (!await write((handle) => endReceipt(handle, beginReceipt(handle, result, subjectOf(criterion)), isThere ? "passed" : "failed", { isThere }))) return false;
    }
    return true;
  };
  if (commands.length === 0) return !apply ? answer("planned") : answer(await lookForFiles() ? "done" : "stopped", { isWritten: true });

  const closed = await closedAttempt(studioRoot, { attemptId, projectId }, apply);
  if (closed.why) return answer("refused", { why: closed.why });
  if (!result.isLockApplied) return answer("refused", { why: "lock" });
  const { record: { place }, snapshot } = closed;
  const root = join(place.path, place.prefix);
  const prove = () => contentAt(place, snapshot, result.commit);
  const besideOf = ({ ignored, submodules, studioGone }: Content) => ({ ignored: namesOf(ignored), submodules: namesOf(submodules), studioGone: namesOf(studioGone) });
  if (!apply) {
    const content = await prove();
    return isResult(content, result) ? answer("planned", { beside: besideOf(content) }) : answer("refused", { why: "otherTree", different: differenceOf(content), beside: besideOf(content) });
  }

  const own = await identityOf(process.pid);
  const isOwn = (lease: AttemptRecord["lease"]) => lease?.work === "check" && JSON.stringify(lease.process) === JSON.stringify(own);
  // Whoever makes a result or removes the work tree has this lock, too.
  await withStudioLock(studioRoot, () => write((handle, { record }) => {
    if (record.lease || record.tree !== "ready") throw busy();
    const until = Date.now() + (commands.reduce((sum, criterion) => sum + (criterion.kind === "command" ? criterion.timeoutSeconds : 0), 0) + 600) * 1000;
    handle.run("INSERT INTO leases (attempt_id, project_id, process, renewed_at, expires_at, work) VALUES (?, ?, ?, ?, ?, 'check')", attemptId, place.projectId, JSON.stringify(own), now(), new Date(until).toISOString());
  }).then((done) => { if (!done) throw changedMeanwhile(); }));
  let isFree = true;
  const runAll = async (): Promise<[Checking["status"], Partial<Checking>]> => {
    const content = await prove();
    const beside = besideOf(content);
    if (!isResult(content, result)) return ["refused", { why: "otherTree", different: differenceOf(content), beside }];
    if (!await lookForFiles()) return ["stopped", { isWritten: true, beside }];
    for (const criterion of commands) {
      if (criterion.kind !== "command") continue;
      if (signal.aborted) return ["stopped", { isWritten: true, beside }];
      const environment = commandEnvironment(process.env, { [ATTEMPT_VARIABLE]: attemptId });
      const folder = await folderOf(root, criterion.directory);
      const subject = subjectOf(criterion, { folder: folder ?? join(root, criterion.directory ?? ""), environment, program: folder === null ? null : await programOf(criterion.run, folder, environment), beside });
      const before = await repositoryState(place.repository, place.branch);
      const begun = await write((handle, { record }) => (isOwn(record.lease) ? beginReceipt(handle, result, subject) : null));
      if (!begun?.value) return ["stopped", { isWritten: true, beside }];
      const receiptId = begun.value;
      // If anything goes wrong now, nobody knows what still runs.
      isFree = false;
      const end = folder ? await runCheck(criterion, { folder, environment, attemptId, signal, onProcess: (process) => keptExecution.change(studioRoot, (handle) => { noteCheckProcess(handle, receiptId, process); }) }) : NO_FOLDER;
      isFree = end.remaining === 0;
      const after = await prove().catch(() => null);
      const isSame = after !== null && isResult(after, result);
      const outcome: CommandOutcome = { ...end, outputDigest: blobDigest(Buffer.from(end.output)), repository: changedNames(before, await repositoryState(place.repository, place.branch)), changed: after && (isSame ? namesOf([]) : differenceOf(after)), isAltered: !after || after.different.some((path) => !after.added.includes(path)) };
      // It counts for what was checked, whatever has become of the task meanwhile. But the attempt may not be ours any more.
      const isKept = await keptExecution.change(studioRoot, (handle) => {
        const lease = handle.get<{ process: string; work: "check" }>("SELECT process, work FROM leases WHERE attempt_id = ?", attemptId);
        return lease?.work === "check" && lease.process === JSON.stringify(own) && endReceipt(handle, receiptId, passes(outcome), outcome);
      });
      if (!isKept || !isFree || !isSame) {
        const isLast = isKept && isFree && criterion === commands.at(-1);
        return [isLast ? "done" : "stopped", { isWritten: true, beside, ...(after ? { different: differenceOf(after) } : {}) }];
      }
    }
    return ["done", { isWritten: true, beside }];
  };
  const [status, more] = await runAll().finally(async () => {
    // What could not be ended may still write there, so nobody else begins before a person has looked.
    if (isFree) {
      await keptExecution.change(studioRoot, (handle) => {
        if (handle.get("SELECT 1 FROM leases WHERE attempt_id = ? AND work = 'check' AND process = ?", attemptId, JSON.stringify(own))) release(handle, attemptId);
      });
    }
  });
  return answer(status, more);
}
/** The rules and programs of now. */
const madeWith = (git: string | null): Pick<Subject, "rules" | "system"> => ({
  rules: { receipt: RECEIPT_RULES, policy: COMMAND_POLICY.version, policyDigest: COMMAND_POLICY_DIGEST }, system: { platform: platform(), release: systemRelease(), arch: arch(), node: process.versions.node, git },
});
const busy = () => new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "Something is at work in this work tree. Do it again when that has ended. See: studio task attempts", retryable: true });
export const anotherResult = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "result.another" }] }, { message: "This is not the last result of this attempt. Look at it again." });

type Ended = Omit<CommandOutcome, "repository" | "changed" | "isAltered" | "outputDigest">;
const NO_FOLDER: Ended = { endedBy: "noFolder", exitCode: null, signal: null, milliseconds: 0, outputBytes: 0, left: 0, remaining: 0, others: 0, output: "" };
async function runCheck({ run, timeoutSeconds }: Extract<TaskCriterion, { kind: "command" }>, { folder, environment, attemptId, signal, onProcess }: { folder: string; environment: Record<string, string>; attemptId: string; signal: AbortSignal; onProcess(process: ProcessIdentity): Promise<void> }): Promise<Ended> {
  const child = startCommand(run, { cwd: folder, env: environment as unknown as NodeJS.ProcessEnv });
  try {
    return await watchCommand(child, { attemptId, timeoutSeconds, signal, onProcess });
  } catch (error) {
    child.signalGroup("SIGKILL");
    throw error;
  }
}

export interface JudgeOptions extends AttemptRequest {
  by: "human";
  /** Of the result that the person has looked at. */
  digest: string;
  criterionId: string;
  isPassed: boolean;
  note?: string;
  apply?: boolean;
}
const MAX_NOTE = 4000;
export const isNote = (note: unknown): note is string => typeof note === "string" && note.trim() !== "" && note.length <= MAX_NOTE && !note.includes("\0") && note.isWellFormed();
/** Writes down what a person says about a criterion that only a person can judge, for this very result. */
export async function judgeCriterion({ studioRoot, projectId, attemptId, by, digest, criterionId, isPassed, note, apply = false }: JudgeOptions): Promise<{ isWritten: boolean; result: RecordedResult; standings: CriterionStanding[] }> {
  assertPerson(by);
  if (typeof isPassed !== "boolean" || (note !== undefined && !isNote(note))) throw invalid([{ pointer: "", rule: "answer.invalid" }], "Answer");
  await assertReader(studioRoot, projectId);
  const look = (handle: ReadHandle) => {
    const found = underReview(handle, { attemptId, projectId });
    if (found.result.digest !== digest) throw anotherResult();
    const criterion = found.task.content.criteria.find((one) => one.criterionId === criterionId);
    if (criterion?.kind !== "manual") throw invalid([{ pointer: "/criterionId", rule: "criterion.notForAPerson" }], "Answer");
    return { ...found, criterion };
  };
  const found = await keptExecution.read(studioRoot, look);
  if (!found) throw hidden();
  if (!apply) return { isWritten: false, result: found.result, standings: found.standings };
  return keptExecution.change(studioRoot, (handle) => {
    const { task, result, criterion } = look(handle);
    const { commit, tree, lockDigest } = result;
    endReceipt(handle, beginReceipt(handle, result, {
      commit, tree, lockDigest, taskRevision: task.revision, criterion, criterionDigest: criterionDigest(criterion), ...madeWith(null),
    }), isPassed ? "passed" : "failed", { note: note ?? null });
    return { isWritten: true, result, standings: standingsOf(handle, result, task) };
  });
}
