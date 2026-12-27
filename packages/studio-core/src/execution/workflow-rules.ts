// Where a workflow stands (M4-ADR-0065). Pure: it follows from what a person
// agreed to when they started it, and from what the tasks, attempts, receipts
// and decisions say now. Nothing here is a second word on any of these.

import type { PublicError } from "#protocol/errors.ts";
import type { StudioId } from "#protocol/ids.ts";
import type { TaskLimits } from "#protocol/task.ts";
import { type StepKind, type WorkflowDocument, inStepOrder } from "#protocol/workflow.ts";
import { type Amounts, NOTHING, type RunOutcome, roomOf, shareOf } from "#execution/attempt-rules.ts";
import type { AttemptStatus } from "#execution/attempt-records.ts";
import type { ReceiptState } from "#execution/receipts.ts";
import type { StoredState, Wait } from "#execution/task-rules.ts";

/** One task as it was agreed to. Another revision of it is another task. */
export interface AgreedTask {
  /** What the definition calls it. */
  name: string;
  taskId: StudioId<"task">;
  revision: number;
  /** The number of the last attempt that was there before and is none of this workflow's business. */
  after: number;
  /** The most that its attempts may use, as far as the person has agreed to them at the start. */
  most: Amounts;
}
/** What a person has started. Written once; no file and no later revision changes it. */
export interface WorkflowContent {
  schemaVersion: 1;
  definition: WorkflowDocument;
  tasks: AgreedTask[];
  model: string;
  /** How many more attempts there may be at each task after faults of the model or its server. */
  retries: number;
}

/** What there is without a file: work on each task, check it, show it to the person. A task waits for the review of those that it depends on. */
export function usualSteps(tasks: readonly { name: string; hasChecks: boolean; dependsOn: readonly string[] }[]): WorkflowDocument {
  return {
    schemaVersion: 1, steps: tasks.flatMap(({ name, hasChecks, dependsOn }) => [
      { stepId: `${name}-work`, kind: "agentTask" as const, task: name, ...(dependsOn.length > 0 ? { dependsOn: dependsOn.map((other) => `${other}-review`) } : {}) },
      ...(hasChecks ? [{ stepId: `${name}-checks`, kind: "verification" as const, task: name, dependsOn: [`${name}-work`] }] : []),
      { stepId: `${name}-review`, kind: "humanReview" as const, task: name, dependsOn: [`${name}-${hasChecks ? "checks" : "work"}`] },
    ]),
  };
}

/** What so many attempts can use at most, one after the other, when each uses up its part. */
export function mostOf(limits: TaskLimits, spent: Amounts, attempts: number): Amounts {
  let most = NOTHING;
  for (let count = 0; count < attempts; count += 1) {
    const share = shareOf(roomOf(limits, { attempts: spent.attempts + most.attempts, minutes: spent.minutes + most.minutes, tokens: spent.tokens + most.tokens }));
    if (!share) break;
    most = { attempts: most.attempts + 1, minutes: most.minutes + share.minutes, tokens: most.tokens + share.tokens };
  }
  return most;
}

/** `first`: what the start allows. `retry`: after a fault of the model, within `retries`. `again`: a person has asked for just this one. */
export type ClaimReason = "first" | "retry" | "again";
export interface AttemptFacts {
  attemptId: StudioId<"attempt">;
  status: AttemptStatus;
  hasBegun: boolean;
  endedAt: string | null;
  outcome: RunOutcome | null;
  reason: string | null;
  isTreeMade: boolean;
  lease: { work: "run" | "check"; isOverdue: boolean } | null;
  isAsking: boolean;
  /** A person said no to one of its commands. */
  hasNo: boolean;
  /** A command of it began, and nobody knows its end. */
  hasDoubt: boolean;
  /** Null when a person claimed it themselves. */
  claimedAs: ClaimReason | null;
}
export interface TaskFacts {
  /** Null when it was deleted. */
  task: { state: StoredState; revision: number } | null;
  /** A person has accepted it, at the revision that was agreed to. Whatever became of it later. */
  isAccepted: boolean;
  /** Its dependencies that are not there. */
  waits: Wait[];
  /** Those after `AgreedTask.after`, the oldest first. */
  attempts: AttemptFacts[];
  /** The work of the last of them was sent back. */
  isSentBack: boolean;
  /** Of the last that began: whether there is a result, and what is known of its criteria, but for those that only a person can judge. */
  hasResult: boolean;
  checks: { criterionId: string; state: ReceiptState | "open"; wasUnseen: boolean }[];
  /** Attempts that this workflow is known to have started, but that the database does not have: it is an older one. */
  strangers: number;
  /** See `placeOf`. */
  permits: ReadonlySet<string>;
}

/** Names the moment at which a person allows one more attempt, so that it is good for one, however often they say so. */
export const placeOf = ({ attempts, strangers }: Pick<TaskFacts, "attempts" | "strangers">) => `${attempts.at(-1)?.attemptId ?? "none"} ${strangers}`;

/** Whether this is still the last attempt. Those that the database does not know are no matter of the database. */
export const isSamePlace = (place: string, last: string | undefined) => place.split(" ")[0] === (last ?? "none");

/** What can be done next without a person, each at most once by its key. */
export type StepAction =
  | { kind: "claim"; as: ClaimReason; place: string }
  | { kind: "prepare"; attemptId: StudioId<"attempt"> }
  | { kind: "start"; attemptId: StudioId<"attempt"> }
  /** Whether something of it still runs, and if that is known, write down that it is over. */
  | { kind: "look"; attemptId: StudioId<"attempt"> }
  | { kind: "collect"; attemptId: StudioId<"attempt"> }
  | { kind: "check"; attemptId: StudioId<"attempt">; criterionId: string };
export const keyOf = (action: StepAction) => [action.kind, action.kind === "claim" ? action.place : action.attemptId, action.kind === "check" ? action.criterionId : ""].join(" ").trim();

/**
 * - `pending`: other steps come first, or other tasks.  - `eligible`: it can go on by itself.
 * - `running`: something is at work.  - `waiting`: for a person; see `why`.
 * - `needsLook`: nobody knows what became of something. Nothing of it is done again before a person has looked.
 * - `failed`: a check did not pass.  - `stopped`: it never goes on in this workflow.
 */
export type StepState = "pending" | "eligible" | "running" | "waiting" | "needsLook" | "failed" | "stopped" | "done";
/** What only trying can tell. The driver writes it down, for the action that it tried. */
export type HaltReason =
  | "unmerged" | "place" | "unknownTree" | "model" | "credentials" | "unseen" | "noProgress" | "error"
  | "problems" | "tooMany" | "noTree" | "noTask" | "neverBegan" | "otherTree" | "lock";
export type StepWhy = HaltReason
  | "revised" | "deleted" | "cancelled" | "before"
  | "notReleased" | "noRoom" | "dependency" | "sentBack" | "ended" | "notMade" | "byHand" | "answer" | "review"
  | "interrupted" | "olderDatabase" | "checkUnseen" | "checks" | "damaged";
const DOUBTS: readonly HaltReason[] = ["unknownTree", "unseen"];
export interface Halt {
  action: string;
  why: HaltReason;
  /** Attempts that are in the way, or that a person has to merge first, with the commit. */
  about: { attemptId: StudioId<"attempt">; commit: string | null }[];
  error: PublicError | null;
}

export interface StepStanding {
  stepId: string;
  kind: StepKind;
  taskId: StudioId<"task">;
  state: StepState;
  why: StepWhy | null;
  /** Null when there is nothing that could be done without a person. */
  action: StepAction | null;
  /** Not before this time, because the model or its server had a fault. */
  notBefore: string | null;
  /** The last one, if there was any. */
  attemptId: StudioId<"attempt"> | null;
  /** How its run ended. */
  end: { outcome: RunOutcome | null; reason: string | null } | null;
  waitsFor: Wait[];
  halt: Halt | null;
}
type Found = Pick<StepStanding, "state"> & Partial<Pick<StepStanding, "why" | "action" | "notBefore" | "waitsFor">>;

const [FIRST_PAUSE_MS, LONGEST_PAUSE_MS] = [60_000, 30 * 60_000];
/** Longer after each fault. */
export const pauseAfter = (faults: number) => Math.min(LONGEST_PAUSE_MS, FIRST_PAUSE_MS * 2 ** (faults - 1));

/** A pause that would be longer than any is due to a clock that was put right, and is over. */
export const isDue = (notBefore: string | null, time: number) => notBefore === null || Date.parse(notBefore) <= time || Date.parse(notBefore) - time > LONGEST_PAUSE_MS;

/** Only a fault of the model or its server is a reason to try again by itself. Any other end is known, too, but would come again, or a person wanted it. */
const mayRetry = ({ claimedAs, outcome, reason, hasNo }: AttemptFacts) => claimedAs !== null && outcome === "failed" && reason === "model" && !hasNo;

function workOf({ revision }: AgreedTask, retries: number, facts: TaskFacts): Found {
  const { task, isAccepted, attempts, permits } = facts;
  if (isAccepted) return { state: "done" };
  if (!task) return { state: "stopped", why: "deleted" };
  const last = attempts.at(-1);
  // It has ended, but its place is not free before that is seen, whatever becomes of its task. Making a result looks, too.
  if (last?.lease?.work === "run" && !["claimed", "running"].includes(last.status) && task.state !== "review") return { state: "eligible", action: { kind: "look", attemptId: last.attemptId } };
  if (task.state === "cancelled") return { state: "stopped", why: "cancelled" };
  if (task.revision !== revision) return { state: "stopped", why: "revised" };
  if (task.state === "active") {
    if (last?.status === "claimed") return last.claimedAs === null ? { state: "waiting", why: "byHand" } : { state: "eligible", action: { kind: last.isTreeMade ? "start" : "prepare", attemptId: last.attemptId } };
    if (last?.status !== "running") return { state: "needsLook", why: "damaged" };
    return { state: "running", why: last.isAsking ? "answer" : null, action: last.lease?.isOverdue ? { kind: "look", attemptId: last.attemptId } : null };
  }
  if (task.state === "review") {
    const worked = attempts.findLast(({ hasBegun }) => hasBegun);
    if (!worked) return { state: "needsLook", why: "damaged" };
    return facts.hasResult ? { state: "done" } : { state: "eligible", action: { kind: "collect", attemptId: worked.attemptId } };
  }
  if (task.state === "failed") return { state: "waiting", why: "noRoom" };
  if (task.state !== "ready") return { state: "waiting", why: "notReleased" };
  const place = placeOf(facts);
  const claim = (as: ClaimReason, notBefore: string | null = null): Found => ({ state: "eligible", action: { kind: "claim", as, place }, notBefore });
  if (permits.has(place)) return claim("again");
  if (facts.strangers > 0) return { state: "needsLook", why: "olderDatabase" };
  if (!last) return claim("first");
  if (facts.isSentBack) return { state: "waiting", why: "sentBack" };
  if (!last.hasBegun) return { state: "waiting", why: "notMade" };
  if (last.hasDoubt || last.status === "interrupted") return { state: "needsLook", why: "interrupted" };
  const faults = attempts.filter(({ claimedAs }) => claimedAs === "retry").length + 1;
  return mayRetry(last) && faults <= retries ? claim("retry", new Date(Date.parse(last.endedAt!) + pauseAfter(faults)).toISOString()) : { state: "waiting", why: "ended" };
}

function checksOf({ attempts, checks }: TaskFacts): Found {
  const { attemptId, lease } = attempts.findLast(({ hasBegun }) => hasBegun)!;
  // Somebody is at it, or was ended before anything of it was written down.
  if (lease?.work === "check" || checks.some(({ state }) => state === "running")) return { state: "running", action: { kind: "look", attemptId } };
  const open = checks.find(({ state }) => state === "open");
  if (open) return { state: "eligible", action: { kind: "check", attemptId, criterionId: open.criterionId } };
  if (checks.some(({ state, wasUnseen }) => state === "couldNotRun" && wasUnseen)) return { state: "needsLook", why: "checkUnseen" };
  return checks.every(({ state }) => state === "passed") ? { state: "done" } : { state: "failed", why: "checks" };
}

/** Every step as it stands, in the order of the definition. */
export function stepsOf({ definition, tasks, retries }: Pick<WorkflowContent, "definition" | "tasks" | "retries">, factsOf: (taskId: string) => TaskFacts, halts: ReadonlyMap<string, Halt>): StepStanding[] {
  const found = new Map<string, StepStanding>();
  const inWorkflow = new Set<string>(tasks.map(({ taskId }) => taskId));
  for (const { stepId, kind, task: name, dependsOn = [] } of inStepOrder(definition.steps)!) {
    const agreed = tasks.find((one) => one.name === name)!;
    const facts = factsOf(agreed.taskId);
    const before = dependsOn.map((id) => found.get(id)!);
    const own = [...found.values()].filter(({ taskId }) => taskId === agreed.taskId);
    /** Whether the steps before let it begin. A person looks at the work of a task also when its checks have failed, or were not seen to end. */
    const gate = (): Found | null => {
      if (before.some(({ state }) => state === "stopped")) return { state: "stopped", why: "before" };
      const isOpen = ({ state, kind: other, taskId, halt }: StepStanding) => state !== "done" && !(other === "verification" && taskId === agreed.taskId && ["failed", "needsLook"].includes(state) && !halt);
      return before.some(isOpen) || own.some(isOpen) ? { state: "pending" } : null;
    };
    const stand = (): Found => {
      if (facts.isAccepted) return { state: "done" };
      if (kind !== "agentTask") return own[0].state === "stopped" ? { state: "stopped", why: own[0].why } : gate() ?? (kind === "verification" ? checksOf(facts) : { state: "waiting", why: "review" });
      const work = workOf(agreed, retries, facts);
      // What was begun goes on. Only a new attempt waits for what comes before it.
      if (work.action?.kind !== "claim") return work;
      const closed = gate();
      if (closed || facts.waits.length === 0) return closed ?? work;
      return facts.waits.every(({ taskId, reason }) => inWorkflow.has(taskId) && !["cancelled", "deleted", "noArtifact"].includes(reason)) ? { state: "pending", waitsFor: facts.waits } : { state: "waiting", why: "dependency", waitsFor: facts.waits };
    };
    const { state, why = null, action = null, notBefore = null, waitsFor = [] } = stand();
    const last = facts.attempts.at(-1);
    const step: StepStanding = { stepId, kind, taskId: agreed.taskId, state, why, action, notBefore, attemptId: last?.attemptId ?? null, end: last?.endedAt ? { outcome: last.outcome, reason: last.reason } : null, waitsFor, halt: null };
    const halt = halts.get(stepId);
    found.set(stepId, action && halt?.action === keyOf(action) ? { ...step, state: DOUBTS.includes(halt.why) ? "needsLook" : "waiting", why: halt.why, action: null, halt } : step);
  }
  return definition.steps.map(({ stepId }) => found.get(stepId)!);
}

/**
 * - `done`: a person has accepted every task.  - `stopped`: nothing is left that could go on here, and not everything is done.
 * - `cancelled`: and nothing of it is running.  - `cancelling`: a person wants that, but it is not known yet that nothing is running.
 * - `paused`: nothing new begins.  - `running`: a process drives it.
 * - `idle`: it could go on, or something of it runs, but no process drives it.
 * - `needsLook`, `waiting`: nothing can be done before a person has done something.
 */
export type WorkflowState = "done" | "stopped" | "cancelled" | "cancelling" | "paused" | "running" | "idle" | "needsLook" | "waiting";
export function stateOfWorkflow({ isCancelled, isCancelling, isPaused, isDriven }: { isCancelled: boolean; isCancelling: boolean; isPaused: boolean; isDriven: boolean }, steps: readonly Pick<StepStanding, "state">[]): WorkflowState {
  const has = (...states: StepState[]) => steps.some(({ state }) => states.includes(state));
  if (isCancelled) return "cancelled";
  if (!steps.some(({ state }) => state !== "done")) return "done";
  if (isCancelling) return "cancelling";
  if (!steps.some(({ state }) => !["done", "stopped"].includes(state))) return "stopped";
  if (isPaused) return "paused";
  if (isDriven) return "running";
  return has("eligible", "running") ? "idle" : has("needsLook") ? "needsLook" : "waiting";
}
export const isOver = (state: WorkflowState) => ["done", "stopped", "cancelled"].includes(state);
/** Whether anything of it can still come in this workflow. What is stopped there stays so. */
export const isGoingOn = ({ state }: Pick<StepStanding, "state">) => state !== "done" && state !== "stopped";
/** What the person has to do something about. */
export const waitsForPerson = ({ state, why }: Pick<StepStanding, "state" | "why">) => ["waiting", "needsLook", "failed"].includes(state) || why === "answer";
