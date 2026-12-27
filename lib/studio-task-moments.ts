import type { CriterionStanding, NotAcceptable, StepWhy, TaskStanding } from "../packages/studio-core/src/execution/index";

// Where a task stands for the person who looks at it (fork only, M4-ADR-0067):
// one word for each moment, and whether it waits for them. The list, the page of
// a task and the mark on the Studio button all go by this. Pure, and with types
// only from studio-core: the page has it, too.

/**
 * - `incomplete`: something is missing before it can begin.  - `ready`: it can begin.  - `waitsFor`: other tasks come first.
 * - `queued`: its turn comes by itself, after another one.  - `working`: Pi is at it.  - `checking`: Studio is.  - `asking`: Pi waits for an answer.
 * - `result`: there is something to look at.  - `accepted`.  - `givenUp`.
 * - `again`: the last attempt ended without a result, or was sent back, and only the person can say that there is another.
 * - `merge`: it builds on accepted work that is not merged yet.  - `noRoom`: its limits are used up.
 * - `paused`.  - `stalled`: it could go on, but no process drives it.  - `stuck`: it was tried, and `why` says what is in the way.
 * - `stopping`.  - `stopUnknown`: the person wants it to stop, and nobody can say that it has.
 */
export const MOMENTS = [
  "asking", "result", "again", "merge", "noRoom", "stalled", "stuck", "stopUnknown", "stopping", "working", "checking", "queued", "paused", "ready", "incomplete", "waitsFor", "accepted", "givenUp",
] as const;
export type Moment = (typeof MOMENTS)[number];
/** Nothing of these goes on without the person. */
const WAITING: readonly Moment[] = ["asking", "result", "again", "merge", "noRoom", "stalled", "stuck", "stopUnknown"];
/** Of these something changes by itself, so it is worth looking again soon. */
const MOVING: readonly Moment[] = ["working", "checking", "stopping"];
export const isWaiting = (moment: Moment) => WAITING.includes(moment);
export const isMoving = (moment: Moment) => MOVING.includes(moment);

/** One thing that waits for the person, so that what is new can be told from what they have seen. */
export const waitingMark = ({ id, moment, attempt }: { id: string; moment: Moment; attempt: { id: string } | null }): string => `${id} ${moment} ${attempt?.id ?? ""}`;

export interface Standing { moment: Moment; why: StepWhy | null }
const AGAIN: readonly (StepWhy | null)[] = ["sentBack", "ended", "notMade", "interrupted", "olderDatabase"];
const isOver = (state: string) => ["done", "stopped", "cancelled"].includes(state);

/** Whether nothing comes of it for this task any more, also when others in it go on: the task was revised, or one before it was, or given up. */
export const isFlowOver = ({ isCurrent, state, steps }: Pick<NonNullable<TaskStanding["workflow"]>, "isCurrent" | "state" | "steps">) => !isCurrent || isOver(state) || steps.every((step) => step.state === "done" || step.state === "stopped");

type Seen = Pick<TaskStanding, "task" | "attempt" | "workflow" | "review">;
interface Now { isAsking?: boolean; isBeingStopped?: boolean; isBeingChecked?: boolean }
/** All tasks of a project. There is one at work at a time, so of those that could begin by themselves only the first is about to, when nothing else is at work. */
export function momentsOf<S extends Seen>(tasks: readonly S[], nowOf: (standing: S) => Now): Standing[] {
  const all = tasks.map((standing) => momentOf(standing, nowOf(standing)));
  const isNext = (index: number) => all[index].moment === "working" && tasks[index].task.state === "ready";
  let isBusy = all.some(({ moment }, index) => ["working", "checking", "asking", "stopping"].includes(moment) && !isNext(index));
  return all.map((one, index) => {
    if (!isNext(index)) return one;
    const isBehind = isBusy;
    isBusy = true;
    return isBehind ? { moment: "queued", why: null } : one;
  });
}

/** `isAsking`: a command of it waits for an answer. `isBeingStopped`, `isBeingChecked`: this process is just at that, whatever has become of the workflow. */
export function momentOf({ task, attempt, workflow, review }: Seen, { isAsking = false, isBeingStopped = false, isBeingChecked = false }: Now = {}): Standing {
  const at = (moment: Moment, why: StepWhy | null = null): Standing => ({ moment, why });
  if (task.state === "accepted") return at("accepted");
  if (task.state === "cancelled") return at("givenUp");
  // What was agreed to for another revision is over for this one.
  const flow = workflow && !isFlowOver(workflow) ? workflow : null;
  if (workflow?.state === "cancelling" || isBeingStopped) return at(isBeingStopped ? "stopping" : "stopUnknown");
  if (isAsking) return at("asking");
  const step = flow?.steps.find(({ state }) => state !== "done") ?? null;
  // Its process is not there any more, or has said nothing for long. One that was paused leaves as soon as nothing of it is at work.
  const isAlone = flow !== null && (flow.state === "idle" || (flow.state === "paused" && flow.driver === null) || flow.driver?.isSilent === true);

  if (task.state === "active") {
    if (attempt?.isStopping) return at("stopping");
    // Also while the attempt has not ended as far as anybody knows: whoever drove it has given up looking.
    if (step?.state === "waiting" || step?.state === "needsLook") return at("stuck", step.why);
    if (attempt?.status === "running") return isAlone && step?.action?.kind === "look" ? at("stalled") : at("working");
    if (flow?.state === "paused" && isAlone) return at("paused");
    return flow && !isAlone ? at("working") : at("stalled");
  }
  if (task.state === "review") {
    if (review?.standings.some(({ state }) => state === "running")) return at(isAlone && !isBeingChecked ? "stalled" : "checking");
    // A check whose end nobody saw is looked at with the result. What was tried in vain is not.
    if (step && step.kind !== "humanReview" && (step.halt || (step.kind === "agentTask" && ["waiting", "needsLook"].includes(step.state)))) return at("stuck", step.why);
    if (flow && step && step.kind !== "humanReview" && ["eligible", "running"].includes(step.state)) return at(flow.state === "paused" ? "paused" : isAlone ? "stalled" : "checking");
    return at("result");
  }
  if (task.state === "failed") return at("noRoom");
  if (flow && step) {
    if (AGAIN.includes(step.why)) return at("again", step.why);
    if (step.why === "unmerged") return at("merge", step.why);
    if (step.state === "pending" || step.why === "dependency") return at("waitsFor", step.why);
    if (["waiting", "needsLook"].includes(step.state)) return at("stuck", step.why);
    if (flow.state === "paused") return at("paused");
    return at(isAlone ? "stalled" : "working");
  }
  if (task.lacks.length > 0) return at("incomplete");
  return at(task.waitsFor.length > 0 ? "waitsFor" : "ready");
}

/** Why a result cannot be accepted, the first thing first. `criterion` is the one that it is about. */
export type Obstacle = { why: "outside" } | { why: "running" | "failed" | "couldNotRun" | "open" | "unjudged"; criterion: string; more: number };
export function obstacleOf(standings: readonly { criterionId: string; kind: string; state: CriterionStanding["state"] }[], obstacles: readonly NotAcceptable[]): Obstacle | null {
  if (obstacles.includes("outside")) return { why: "outside" };
  const open = standings.filter(({ state }) => state !== "passed");
  if (open.length === 0) return null;
  // What the person can do at once comes last: it is of no use while a check has failed.
  const order = ["running", "failed", "couldNotRun", "open", "unjudged"] as const;
  const whyOf = ({ kind, state }: (typeof open)[number]) => (state === "open" && kind === "manual" ? "unjudged" : state as Exclude<typeof state, "passed">);
  const [first] = [...open].sort((a, b) => order.indexOf(whyOf(a)) - order.indexOf(whyOf(b)));
  return { why: whyOf(first), criterion: first.criterionId, more: open.length - 1 };
}
