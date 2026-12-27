// Attempts at tasks (M4-ADR-0049 to 0051): claiming a task for one, what is at
// work and what became of it, giving one up, and what a process that works on
// one has to say. The runs themselves are in runs.ts.
//
// A task's text is the person's own, and so are the names of files, so no error
// repeats them.

import { join, resolve } from "node:path";
import { StudioError, invalid } from "#protocol/errors.ts";
import { createId, isId, type StudioId } from "#protocol/ids.ts";
import { withStudioLock } from "#project/write-lock.ts";
import { assertReader, hidden } from "#registry/projects.ts";
import { readStudio } from "#registry/studio.ts";
import { type Amounts, type Evidence, type Fate, LEASE_SECONDS, RUN_OUTCOMES, type RunOutcome, type Standing, WRITERS_PER_PROJECT, fateOf, roomOf, shareOf, standingOf } from "#execution/attempt-rules.ts";
import {
  type AttemptRecord, type AttemptStatus, type Reservation, type TreeRecord, UNKNOWN_USE, type Usage, attemptFor, attemptRecords, endAttemptRecord, enqueue, finish, isLive, now, raiseFence, release, setTree, writeClaim, writersOf,
} from "#execution/attempt-records.ts";
import { type ReadHandle, type WriteHandle, keptExecution } from "#execution/database.ts";
import { type Basis, basisOf, isIn, treesOf } from "#execution/git.ts";
import { ATTEMPT_VARIABLE, type ProcessIdentity, identityOf, lookAround, sightingOf } from "#execution/processes.ts";
import { decisionsOf, isHeld, resultsOf } from "#execution/result-records.ts";
import { type Snapshot, type StepOptions, type StepResult, carryOut } from "#execution/steps.ts";
import { type CurrentTask, type Tasks, inOrder, stateOf, stepFrom } from "#execution/task-rules.ts";
import { type ListedTask, assertPerson, changedMeanwhile, currentTasks, damaged, listed, taskFor, writeState } from "#execution/tasks.ts";
import { ownPlace } from "#execution/own-place.ts";
import { type TreeState, type Work, branchFor, hasWork, ownerOf, readMark, stateOfTree, workIn, writeMark } from "#execution/work-tree.ts";

/** An attempt with what can be seen of it now. */
export interface Observed {
  record: AttemptRecord;
  fate: Fate;
  standing: Standing;
  /** Processes that have to do with it. `isCertain`: the very one that was let in. */
  processes: { pid: number; isCertain: boolean }[];
  tree: TreeState;
}
/** Looks once at the machine for all of them, after the database and the marks were read: whoever was let in before that is seen. */
export async function observe(records: readonly AttemptRecord[]): Promise<Observed[]> {
  const read: { record: AttemptRecord; tree: TreeState; known: ProcessIdentity[]; evidence: Omit<Evidence, "seen"> }[] = [];
  for (const record of records) {
    const [tree, mark] = [await stateOfTree(record.place), await readMark(record.place)];
    const known = [record.lease?.process, mark, ...record.commands].filter((one): one is ProcessIdentity => Boolean(one) && one !== "damaged");
    read.push({ record, tree, known, evidence: { known: mark === "damaged" ? mark : known, hasPlace: tree.isKnown || record.tree === "making" } });
  }
  const isOpen = ({ record, evidence }: (typeof read)[number]) => record.lease !== null && fateOf({ ...evidence, seen: null }) !== "neverBegan";
  const machine = read.some(isOpen) ? await lookAround() : null;
  const found: Observed[] = [];
  for (const { record, tree, known, evidence } of read) {
    const { place, lease, attempt } = record;
    if (!lease) {
      found.push({ record, fate: "neverBegan", standing: "closed", processes: [], tree });
      continue;
    }
    const seen = machine && sightingOf(machine, place.attemptId, known);
    const fate = fateOf({ ...evidence, seen: seen && { boot: machine.boot, running: seen.running.length, traces: seen.traces.length } });
    const standing = standingOf({
      hasLease: true, isLive: isLive(record), gaveWord: attempt !== null && !isLive(record) && lease.work === "run", isTreeMade: record.tree !== "making", isOverdue: lease.expiresAt !== null && lease.expiresAt < now(),
    }, fate);
    const processes = seen ? [...seen.running.map(({ pid }) => ({ pid, isCertain: true })), ...seen.traces.map(({ pid }) => ({ pid, isCertain: false }))] : [];
    found.push({ record, fate, standing, processes, tree });
  }
  return found;
}

export interface Attempt {
  attemptId: StudioId<"attempt">;
  projectId: StudioId<"project">;
  /** Null when the database does not know the attempt, but its work tree is there. */
  taskId: StudioId<"task"> | null;
  taskRevision: number | null;
  number: number | null;
  fence: number | null;
  status: AttemptStatus | null;
  standing: Standing;
  fate: Fate;
  processes: Observed["processes"];
  /** Absolute. For the person at the machine, and in no error. */
  path: string;
  branch: string;
  commit: string | null;
  /** `gone`: the database has it, but its folder is not there. */
  tree: TreeRecord | "gone";
  claimedAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** When its process was last heard. */
  renewedAt: string | null;
  isOverdue: boolean;
  /** It waits for a person: see `listApprovals`. */
  isAsking: boolean;
  /** The attempt has ended, and Studio runs the checks of its task there. */
  isChecking: boolean;
  limits: Reservation[];
}
export function attemptOf({ record: { place, tree: recorded, lease, attempt, isAsking }, standing, fate, processes, tree }: Observed): Attempt {
  const { attemptId, projectId, path, branch } = place;
  return {
    attemptId, projectId, taskId: attempt?.taskId ?? null, taskRevision: attempt?.revision ?? null, number: attempt?.number ?? null, fence: attempt?.fence ?? null, status: attempt?.status ?? null, standing, fate, processes, path, branch,
    commit: attempt?.basis.commit ?? null, tree: recorded === "ready" && !tree.hasFolder ? "gone" : recorded, claimedAt: attempt?.claimedAt ?? null, startedAt: attempt?.startedAt ?? null, endedAt: attempt?.endedAt ?? null,
    renewedAt: lease?.renewedAt ?? null, isOverdue: Boolean(lease?.expiresAt && lease.expiresAt < now()), isAsking, isChecking: lease?.work === "check", limits: attempt?.reservations ?? [],
  };
}

export interface AttemptRequest {
  studioRoot: string;
  /** For whom, as for a task. `null` is the owner of the Studio. */
  projectId: StudioId<"project"> | null;
  attemptId: StudioId<"attempt">;
}

/** All attempts of a project, or with `null` of all, and how each stands now. */
export async function listAttempts({ studioRoot, projectId }: Omit<AttemptRequest, "attemptId">): Promise<Attempt[]> {
  await assertReader(studioRoot, projectId);
  return (await observe(await keptExecution.read(studioRoot, (handle) => attemptRecords(handle, projectId)) ?? [])).map(attemptOf);
}

/** One attempt, with what it started from. That is null when its work tree was never complete. */
export async function readAttempt({ studioRoot, projectId, attemptId }: AttemptRequest): Promise<Attempt & { snapshot: Snapshot | null }> {
  await assertReader(studioRoot, projectId);
  const found = await keptExecution.read(studioRoot, (handle) => ({
    record: attemptFor(handle, attemptId, projectId), snapshot: handle.get<{ content: string }>("SELECT content FROM snapshots WHERE attempt_id = ?", attemptId)?.content ?? null,
  }));
  if (!found) throw hidden();
  return { ...attemptOf((await observe([found.record]))[0]), snapshot: found.snapshot === null ? null : JSON.parse(found.snapshot) as Snapshot };
}

export interface ClaimOptions extends StepOptions {
  /** For whom. It has to be a project when no task is named. */
  projectId: StudioId<"project"> | null;
  /** Without it, the first one of `orderTasks` for which there is room. */
  taskId?: StudioId<"task">;
  /** The one that the person has seen. Needed with `taskId`. */
  revision?: number;
  by: "human";
  /** Any name that Git knows for it. Without it, the result with which the person wanted to go on, or else the commit that is checked out in the project. */
  commit?: string;
  /** The person knows that the attempt begins without accepted work that the task depends on. */
  unmerged?: boolean;
  /** Only for a preview: as if the task had been released, which is about to be decided. */
  asReleased?: boolean;
  apply?: boolean;
  /** A part of the transaction that claims it. When it throws, nothing is claimed. */
  onClaim?(handle: WriteHandle, attemptId: StudioId<"attempt">): void;
}
/** `nothingReady`: no task can be started. `room`: the attempts so far have used up the limits. `writer`: others have the project. `unknownTree`: work trees of attempts that the database does not know. `unmerged`: the commit does not have accepted work that the task depends on; see `standsOn` of the basis. */
export type NoClaim = "nothingReady" | "notReady" | "room" | "writer" | "unknownTree" | "unmerged";
export interface Claim {
  /** `failed`: it was claimed, but its work tree could not be made, so the attempt has ended before it began. `unfinished`: that is still to be done. */
  status: "claimed" | "refused" | "failed" | "unfinished";
  isWritten: boolean;
  why: NoClaim | null;
  /** Null only for `nothingReady`. */
  task: ListedTask | null;
  /** The attempts that are in the way. */
  others: StudioId<"attempt">[];
  /** What is, or would be, set aside for the attempt. */
  share: Amounts | null;
  /** Where it starts, and what of the person's folder it does not have. Null when it was refused before anybody looked. */
  basis: Basis | null;
  /** The folder below which its work tree is made. */
  place: string | null;
  attempt: Attempt | null;
  error?: StudioError;
}

interface Choice { task: CurrentTask | null; tasks: Tasks; share: Amounts | null; why: NoClaim | null; others: StudioId<"attempt">[]; goesOn: (NonNullable<Basis["goesOn"]> & { commit: string }) | null; standsOn: Omit<NonNullable<Basis["standsOn"]>[number], "isIn">[] }

/** The result with which a person wanted the next attempt to go on. What they said later counts instead. */
function goingOn(handle: ReadHandle, taskId: string): Choice["goesOn"] {
  const last = decisionsOf(handle, taskId).at(-1);
  if (last?.decision !== "sentBack" || !last.goesOn) return null;
  const { commit, base, resultId } = resultsOf(handle, last.attemptId).find((one) => one.resultId === last.resultId)!;
  return { commit, base, resultId, attemptNumber: attemptFor(handle, last.attemptId, null).attempt!.number };
}

/** Whether there may be another attempt, and at which task. Asked once to show it, and again in the transaction that writes it. */
function choose(handle: ReadHandle, { projectId, taskId, revision, asReleased = false }: Pick<ClaimOptions, "projectId" | "taskId" | "revision" | "asReleased">, trees: readonly StudioId<"attempt">[]): Choice {
  const shareFor = ({ content: { limits }, spent }: CurrentTask) => (limits ? shareOf(roomOf(limits, spent)) : null);
  let [task, tasks]: [CurrentTask | null, Tasks] = [null, new Map()];
  if (taskId !== undefined) {
    ({ task, tasks } = taskFor(handle, taskId, projectId));
    if (task.revision !== revision) throw changedMeanwhile();
    if (asReleased && task.state !== "ready") task = { ...task, state: stepFrom(task.state, "release") };
    stepFrom(task.state, "claim");
  } else {
    tasks = currentTasks(handle, projectId);
    const ready = inOrder([...tasks.values()].filter(({ state }) => ["draft", "ready", "active", "review"].includes(state))).filter((one) => stateOf(one, tasks) === "ready");
    task = ready.find(shareFor) ?? ready[0] ?? null;
  }
  if (!task) return { task, tasks, share: null, why: "nothingReady", others: [], goesOn: null, standsOn: [] };
  const share = shareFor(task);
  const writers = writersOf(handle, task.projectId);
  const unknown = trees.filter((id) => !handle.get("SELECT 1 FROM workspaces WHERE attempt_id = ?", id));
  const why = stateOf(task, tasks) !== "ready" ? "notReady" : !share ? "room" : writers.length >= WRITERS_PER_PROJECT ? "writer" : unknown.length > 0 ? "unknownTree" : null;
  const standsOn = task.content.dependencies.flatMap(({ taskId: on }) => { const accepted = tasks.get(on)?.accepted; return accepted ? [{ taskId: on, resultId: accepted.resultId, commit: accepted.commit }] : []; });
  return { task, tasks, share, why, others: why === "writer" ? writers : why === "unknownTree" ? unknown : [], goesOn: goingOn(handle, task.taskId), standsOn };
}

/** The attempts of a project whose work trees Git knows, also those that no database does. */
export async function treesOfProject(studioRoot: string, projectId: StudioId<"project">, directory: string) {
  const { studioId } = await readStudio(studioRoot);
  return (await treesOf(directory)).flatMap((tree) => {
    const owner = ownerOf(tree);
    return owner?.studioId === studioId && owner.projectId === projectId ? [{ ...tree, ...owner }] : [];
  });
}

/**
 * Claims a task for a new attempt, or says what that would be. One transaction
 * makes the attempt, sets aside its part of the limits and writes down that its
 * work tree has to be made. That is done afterwards, and if it cannot be, the
 * attempt is taken back. Nothing is run in it.
 */
export async function claimTask({ projectId, taskId, revision, by, commit, unmerged = false, asReleased = false, apply = false, onClaim, ...options }: ClaimOptions): Promise<Claim> {
  const { studioRoot } = options;
  assertPerson(by);
  if (taskId === undefined ? !isId("project", projectId) : revision === undefined) throw invalid([{ pointer: taskId === undefined ? "/projectId" : "/revision", rule: "claim.incomplete" }], "Claim");
  await assertReader(studioRoot, projectId);
  const asked = { projectId, taskId, revision, asReleased: asReleased && !apply };
  const nothing: Claim = { status: "refused", isWritten: false, why: "nothingReady", task: null, others: [], share: null, basis: null, place: null, attempt: null };
  const first = await keptExecution.read(studioRoot, (handle) => choose(handle, asked, []));
  if (!first && taskId !== undefined) throw hidden();
  if (!first?.task) return nothing;
  if (first.why) return { ...nothing, why: first.why, task: listed(first.task, first.tasks), others: first.others };
  const { projectId: owner } = first.task;

  const goesOn = commit === undefined ? first.goesOn : null;
  const { repository, basis: found } = await basisOf({ studioRoot, projectId: owner, commit: commit ?? goesOn?.commit });
  // Accepted is not merged: whoever builds on it has to have it.
  const standsOn: NonNullable<Basis["standsOn"]> = [];
  for (const one of first.standsOn) standsOn.push({ ...one, isIn: await isIn(repository.directory, one.commit, found.commit) });
  const basis: Basis = { ...found, ...(goesOn ? { goesOn: { resultId: goesOn.resultId, attemptNumber: goesOn.attemptNumber, base: goesOn.base } } : {}), ...(standsOn.length > 0 ? { standsOn } : {}) };
  const isLacking = !unmerged && standsOn.some((one) => !one.isIn);
  // Git first and the database after it: a tree that was made meanwhile has been written down before.
  const trees = (await treesOfProject(studioRoot, owner, repository.directory)).map(({ attemptId }) => attemptId);
  const answer = ({ task, tasks, share, why, others }: Choice, more: Partial<Claim> = {}): Claim =>
    ({ ...nothing, status: why ? "refused" : "claimed", why, task: task && listed(task, tasks), others, share, basis, place: repository.place, ...more });
  const decide = (handle: ReadHandle): Choice => {
    const choice = choose(handle, asked, trees);
    if (choice.why) return choice;
    // Something was accepted, or sent back, since it was looked at.
    if (JSON.stringify([choice.goesOn, choice.standsOn]) !== JSON.stringify([first.goesOn, first.standsOn])) throw changedMeanwhile();
    return isLacking ? { ...choice, why: "unmerged" } : choice;
  };
  if (!apply) return answer((await keptExecution.read(studioRoot, decide))!);

  const attemptId = createId("attempt");
  const claim = await keptExecution.change(studioRoot, (handle) => {
    const choice = decide(handle);
    const { task, tasks, share, why } = choice;
    if (why) return answer(choice);
    const next = { ...task!, state: stepFrom(task!.state, "claim"), stateVersion: task!.stateVersion + 1 };
    writeState(handle, task!, next);
    writeClaim(handle, {
      taskId: task!.taskId, revision: task!.revision, fence: raiseFence(handle, owner), share: share!, basis,
      place: { attemptId, projectId: owner, repository: repository.directory, path: join(repository.place, attemptId), prefix: repository.prefix, branch: branchFor(attemptId) },
    });
    onClaim?.(handle, attemptId);
    return answer({ ...choice, task: next, tasks: new Map(tasks).set(next.taskId, next) }, { isWritten: true });
  });
  if (!claim.isWritten) return claim;
  // Another command may have done it meanwhile.
  const { error } = (await completeSteps(options, attemptId).catch((reason: unknown): StepResult[] => {
    if (!(reason instanceof StudioError)) throw reason;
    return [{ attemptId, topic: "tree.make", status: "waiting", error: reason }];
  })).find(({ topic }) => topic === "tree.make") ?? {};
  const attempt = await readAttempt({ studioRoot, projectId: null, attemptId });
  return { ...claim, status: attempt.standing === "preparing" ? "unfinished" : attempt.tree === "ready" ? "claimed" : "failed", attempt, ...(error ? { error } : {}) };
}

/** Does what is still to do outside of the database for one attempt. */
export const completeSteps = (options: StepOptions, attemptId: StudioId<"attempt">): Promise<StepResult[]> => withStudioLock(options.studioRoot, () => carryOut(options, attemptId));

export interface GiveUpOptions extends AttemptRequest, StepOptions {
  by: "human";
  /** The person says that no process of it writes there any more, where Studio cannot know. Never enough while its own process is seen. */
  processesGone?: boolean;
  apply?: boolean;
}
export interface GivingUp {
  /** `refused`: a process has it, or nobody knows whether one has. */
  status: "changed" | "unchanged" | "refused";
  isWritten: boolean;
  /** As it was found. */
  attempt: Attempt;
  /** Where its task goes; null when it has ended before, or its task is not known. */
  taskState: "ready" | "failed" | null;
}

/** Gives an attempt up, for a person. Its work tree stays, with all that is in it, unless it was never complete. */
export async function giveUpAttempt({ projectId, attemptId, by, processesGone = false, apply = false, ...options }: GiveUpOptions): Promise<GivingUp> {
  const { studioRoot } = options;
  assertPerson(by);
  await assertReader(studioRoot, projectId);
  const record = await keptExecution.read(studioRoot, (handle) => attemptFor(handle, attemptId, projectId));
  if (!record) throw hidden();
  const [observed] = await observe([record]);
  const attempt = attemptOf(observed);
  const { standing, fate } = observed;
  if (standing === "closed") return { status: "unchanged", isWritten: false, attempt, taskState: null };
  if (standing === "running" && fate !== "cannotLook" || (["quarantined", "running"].includes(standing) && !processesGone)) return { status: "refused", isWritten: false, attempt, taskState: null };
  const change = (handle: Parameters<Parameters<typeof keptExecution.change>[1]>[0]) => {
    const found = attemptFor(handle, attemptId, projectId);
    // Somebody was let in, or was heard, since it was looked at.
    if (JSON.stringify([found.lease, found.attempt?.status]) !== JSON.stringify([record.lease, record.attempt?.status])) throw changed();
    if (isLive(found)) endAttemptRecord(handle, found, "cancelled", fate === "neverBegan" ? null : UNKNOWN_USE, "givenUp");
    release(handle, attemptId);
    if (finish(handle, "tree.make", attemptId) || found.tree === "making") {
      setTree(handle, attemptId, "removing");
      enqueue(handle, "tree.remove", attemptId);
    }
    return found.attempt && isLive(found) ? taskFor(handle, found.attempt.taskId, null).task.state as "ready" | "failed" : null;
  };
  if (!apply) {
    const isLast = isLive(record) && fate !== "neverBegan" && await keptExecution.read(studioRoot, (handle) => {
      const { content: { limits }, spent } = taskFor(handle, record.attempt!.taskId, null).task;
      // What is set aside now counts whole afterwards, too.
      return !limits || shareOf(roomOf(limits, spent)) === null;
    });
    return { status: "changed", isWritten: false, attempt, taskState: isLive(record) ? isLast ? "failed" : "ready" : null };
  }
  const taskState = await keptExecution.change(studioRoot, change);
  if (record.tree === "making") await completeSteps(options, attemptId).catch(() => {});
  return { status: "changed", isWritten: true, attempt, taskState };
}
/** Writes down that an attempt is over, when that is known. */
export async function writeOver(studioRoot: string, { record: { place: { attemptId } }, fate }: Observed): Promise<void> {
  await keptExecution.change(studioRoot, (handle) => {
    const [found] = attemptRecords(handle, null, "workspaces.attempt_id = ?", attemptId);
    // A person has given it up since. That it is over cannot change any more.
    if (!found?.lease) return;
    if (isLive(found)) endAttemptRecord(handle, found, "interrupted", fate === "neverBegan" ? null : UNKNOWN_USE);
    release(handle, attemptId);
  });
}
const changed = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "attempt.changed" }] }, { message: "Something has happened to this attempt since it was looked at. Look at it again." });

export interface RemoveTreeOptions extends StepOptions {
  attemptId: StudioId<"attempt">;
  by: "human";
  /** The person gives up all work in it that is nowhere else. */
  discard?: boolean;
  apply?: boolean;
}
export interface TreeRemoval {
  /** `refused`: there is work in it, or it is not known that nobody writes there. `unfinished`: it was decided, but is not done; reconciling does it. */
  status: "changed" | "unchanged" | "refused" | "unfinished";
  isWritten: boolean;
  attempt: Attempt;
  /** What would be lost. Null when nobody has looked. */
  work: Work | null;
  error?: StudioError;
}

/** Removes the work tree of an attempt that is closed, for the Studio's owner. Its branch stays when it has commits that are nowhere else. */
export async function removeAttemptTree({ attemptId, by, discard = false, apply = false, ...options }: RemoveTreeOptions): Promise<TreeRemoval> {
  const { studioRoot } = options;
  assertPerson(by);
  const record = await keptExecution.read(studioRoot, (handle) => attemptFor(handle, attemptId, null));
  if (!record) throw hidden();
  const attempt = attemptOf((await observe([record]))[0]);
  if (record.tree === "removed") return { status: "unchanged", isWritten: false, attempt, work: null };
  if (record.lease) return { status: "refused", isWritten: false, attempt, work: null };
  const place = await ownPlace(studioRoot, record.place);
  const looked = await isHeld(studioRoot, place).then((held) => workIn(place, held)).catch((error: unknown) => {
    if (discard && error instanceof StudioError) return null;
    throw error;
  });
  const isKept = looked !== null && !discard && hasWork(looked);
  if (!apply || isKept) return { status: isKept ? "refused" : "changed", isWritten: false, attempt, work: looked };
  return withStudioLock(studioRoot, async (): Promise<TreeRemoval> => {
    await keptExecution.change(studioRoot, (handle) => {
      const { lease, tree, pending } = attemptFor(handle, attemptId, null);
      if (lease) throw changed();
      if (tree === "removed" || pending.includes(discard ? "tree.discard" : "tree.remove")) return;
      setTree(handle, attemptId, "removing");
      enqueue(handle, discard ? "tree.discard" : "tree.remove", attemptId);
    });
    const results = await carryOut(options, attemptId);
    const now = await keptExecution.read(studioRoot, (handle) => attemptFor(handle, attemptId, null).tree);
    // Somebody has worked there since it was looked at.
    const { work = looked, error } = results.at(-1) ?? {};
    return { status: now === "removed" ? "changed" : now === "ready" ? "refused" : "unfinished", isWritten: now === "removed", attempt, work, ...(error ? { error } : {}) };
  });
}

/** Who says something about an attempt: whoever was given its fence. */
export interface Report {
  studioRoot: string;
  attemptId: StudioId<"attempt">;
  fence: number;
}
/** `late`: the attempt is not theirs any more. Nothing has changed, and they have to stop at once. */
export type Heard = "accepted" | "late";

/** The attempt, if this fence is still the one that counts. */
export function current(handle: ReadHandle, { attemptId, fence }: Report): AttemptRecord | null {
  const [record] = attemptRecords(handle, null, "workspaces.attempt_id = ?", attemptId);
  return record?.lease && record.attempt?.fence === fence ? record : null;
}
export function assertReport({ attemptId, fence }: Report): void {
  if (!isId("attempt", attemptId) || !Number.isSafeInteger(fence) || fence < 1) throw invalid([{ pointer: "", rule: "report.invalid" }], "Report");
}
/** Keeps what came too late, and gives that as the answer. */
export async function late({ studioRoot, attemptId, fence }: Report, content: object): Promise<"late"> {
  if (await keptExecution.read(studioRoot, () => true)) {
    await keptExecution.change(studioRoot, (handle) => handle.run("INSERT INTO late_reports (attempt_id, fence, received_at, content) VALUES (?, ?, ?, ?)", attemptId, fence, now(), JSON.stringify(content)));
  }
  return "late";
}
/** What the process that works on an attempt writes down about its run. Refused when the attempt is not its own any more. */
export async function asRunner<T>(report: Report, said: string, work: (handle: WriteHandle, record: AttemptRecord) => T): Promise<{ heard: "accepted"; value: T } | { heard: "late" }> {
  assertReport(report);
  const done = await keptExecution.read(report.studioRoot, () => true) && await keptExecution.change(report.studioRoot, (handle) => {
    const record = current(handle, report);
    return record?.attempt?.status === "running" ? { value: work(handle, record) } : null;
  });
  return done ? { heard: "accepted", ...done } : { heard: await late(report, { said }) };
}
export const runIdOf = (handle: ReadHandle, attemptId: string): StudioId<"run"> => {
  const row = handle.get<{ run_id: StudioId<"run"> }>("SELECT run_id FROM runs WHERE attempt_id = ?", attemptId);
  if (!row) throw damaged();
  return row.run_id;
};

const leaseTimes = () => { const time = Date.now(); return [new Date(time).toISOString(), new Date(time + LEASE_SECONDS * 1000).toISOString()] as const; };

/**
 * Lets one process in, before it does anything. It is written down beside the
 * work tree first, and then here, so that an older database cannot take it for
 * nobody. `folder` is where the project is, and `env` goes to every process that
 * it starts.
 */
export async function startAttempt({ pid = process.pid, ...report }: Report & { pid?: number }): Promise<{ heard: "accepted"; folder: string; env: Record<string, string>; expiresAt: string; identity: ProcessIdentity } | { heard: "late" }> {
  assertReport(report);
  const { studioRoot, attemptId } = report;
  const isOpen = (record: AttemptRecord | null) => record?.attempt?.status === "claimed" && record.lease?.process === null;
  const record = await keptExecution.read(studioRoot, (handle) => current(handle, report));
  if (!record || !isOpen(record)) return { heard: await late(report, { said: "start" }) };
  if (record.tree !== "ready") throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "The work tree of this attempt is not complete. See: studio task reconcile", retryable: true });
  const place = await ownPlace(studioRoot, record.place);
  const identity = await identityOf(pid);
  if (!await writeMark(place, identity)) return { heard: await late(report, { said: "start" }) };
  const [renewedAt, expiresAt] = leaseTimes();
  const isIn = await keptExecution.change(studioRoot, (handle) => {
    if (!isOpen(current(handle, report))) return false;
    handle.run("UPDATE leases SET process = ?, renewed_at = ?, expires_at = ? WHERE attempt_id = ?", JSON.stringify(identity), renewedAt, expiresAt, attemptId);
    handle.run("UPDATE attempts SET status = 'running', started_at = ? WHERE attempt_id = ?", renewedAt, attemptId);
    return true;
  });
  return isIn ? { heard: "accepted", folder: resolve(place.path, place.prefix), env: { [ATTEMPT_VARIABLE]: attemptId }, expiresAt, identity } : { heard: await late(report, { said: "start" }) };
}

/** Says that the process is still there. To be done well before `LEASE_SECONDS` are over; also after that it counts, as long as nobody has given the attempt up. */
export async function renewLease(report: Report): Promise<Heard> {
  assertReport(report);
  const { studioRoot, attemptId } = report;
  if (!await keptExecution.read(studioRoot, () => true)) return "late";
  return keptExecution.change(studioRoot, (handle) => {
    if (current(handle, report)?.attempt?.status !== "running") return "late";
    handle.run("UPDATE leases SET renewed_at = ?, expires_at = ? WHERE attempt_id = ?", ...leaseTimes(), attemptId);
    return "accepted";
  });
}

export interface EndReport extends Report {
  /** What became of the run. That its work is right is not among them: that is for the review. */
  outcome: RunOutcome;
  /** A short name for what was in the way. */
  reason?: string;
  /** Whole numbers, or null for what is not known. */
  used: Usage;
}
/**
 * The last word of whoever works on an attempt, after stopping all that was
 * started. The place is not free by that: only when no process of it is seen any
 * more, which reconciling finds out. When a person has asked before to stop it,
 * it was cancelled, whatever it ended with.
 */
export async function endAttempt({ outcome, reason, used, ...report }: EndReport): Promise<Heard> {
  assertReport(report);
  const amounts: unknown[] = [used?.minutes, used?.tokens];
  if (!RUN_OUTCOMES.includes(outcome) || !amounts.every((amount) => amount === null || (Number.isSafeInteger(amount) && (amount as number) >= 0))) throw invalid([{ pointer: "", rule: "report.invalid" }], "Report");
  const { minutes, tokens } = used;
  const isHeard = await keptExecution.read(report.studioRoot, () => true) && await keptExecution.change(report.studioRoot, (handle) => {
    const record = current(handle, report);
    if (record?.attempt?.status !== "running") return false;
    const isStopped = handle.get("SELECT 1 FROM stop_requests WHERE attempt_id = ?", report.attemptId) !== undefined;
    endAttemptRecord(handle, record, isStopped ? "cancelled" : outcome, { minutes, tokens }, isStopped ? null : reason);
    return true;
  });
  return isHeard ? "accepted" : late(report, { said: "end", outcome, used: { minutes, tokens } });
}
