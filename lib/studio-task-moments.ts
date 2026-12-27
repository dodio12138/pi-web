import type { CriterionStanding, NotAcceptable, StepWhy, TaskStanding } from "../packages/studio-core/src/execution/index";

// Where a task stands for the person who looks at it (fork only, M4-ADR-0067):
// one word for each moment, and whether it waits for them. The list, the page of
// a task and the mark on the Studio button all go by this. Pure, and with types
// only from studio-core: the page has it, too.

/**
 * - `incomplete`: something is missing before it can begin.  - `ready`: it can begin.  - `waitsFor`: other tasks come first.
 * - `working`: Pi is at it.  - `checking`: Studio is.  - `asking`: Pi waits for an answer.
 * - `result`: there is something to look at.  - `accepted`.  - `givenUp`.
 * - `again`: the last attempt ended without a result, or was sent back, and only the person can say that there is another.
 * - `merge`: it builds on accepted work that is not merged yet.  - `noRoom`: its limits are used up.
 * - `paused`.  - `stalled`: it could go on, but no process drives it.  - `stuck`: it was tried, and `why` says what is in the way.
 * - `stopping`.  - `stopUnknown`: the person wants it to stop, and nobody can say that it has.
 */
export const MOMENTS = [
  "asking", "result", "again", "merge", "noRoom", "stalled", "stuck", "stopUnknown", "stopping", "working", "checking", "paused", "ready", "incomplete", "waitsFor", "accepted", "givenUp",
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

/** `isAsking`: a command of it waits for an answer. `isBeingStopped`, `isBeingChecked`: this process is just at that, whatever has become of the workflow. */
export function momentOf({ task, attempt, workflow, review }: Pick<TaskStanding, "task" | "attempt" | "workflow" | "review">, { isAsking = false, isBeingStopped = false, isBeingChecked = false } = {}): Standing {
  const at = (moment: Moment, why: StepWhy | null = null): Standing => ({ moment, why });
  if (task.state === "accepted") return at("accepted");
  if (task.state === "cancelled") return at("givenUp");
  // What was agreed to for another revision is over for this one.
  const flow = workflow?.isCurrent && !isOver(workflow.state) ? workflow : null;
  if (workflow?.state === "cancelling" || isBeingStopped) return at(isBeingStopped ? "stopping" : "stopUnknown");
  if (isAsking) return at("asking");
  const step = flow?.steps.find(({ state }) => state !== "done") ?? null;
  // Its process is not there any more, or has said nothing for long.
  const isAlone = flow !== null && (flow.state === "idle" || flow.driver?.isSilent === true);

  if (task.state === "active") {
    if (attempt?.isStopping) return at("stopping");
    if (attempt?.status === "running") return isAlone && step?.action?.kind === "look" ? at("stalled") : at("working");
    if (step?.state === "waiting") return at("stuck", step.why);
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
