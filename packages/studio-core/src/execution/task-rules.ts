// What follows from what is written down about the tasks (M4-ADR-0048). Pure:
// nothing here reads a database or changes one.

import { compareCodeUnits } from "#protocol/canonical.ts";
import { StudioError } from "#protocol/errors.ts";
import type { StudioId } from "#protocol/ids.ts";
import { type ARTIFACT_KINDS, TASK_PRIORITIES, type TaskDependency } from "#protocol/task.ts";
import { type Amounts, roomOf, shareOf } from "#execution/attempt-rules.ts";
import { type TaskContent, isSameContract } from "#execution/task-content.ts";

/**
 * What the database keeps. `ready`: a person has released the task. `active`:
 * one attempt has it. `review`: a run has ended by itself, and nobody has looked
 * at its work. `accepted`: a person has, for one result, all of whose criteria
 * had passed (M4-ADR-0062).
 */
export type StoredState = "draft" | "ready" | "active" | "review" | "accepted" | "failed" | "cancelled";
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
/** `blocked`: released, but it waits for something. */
export type TaskState = StoredState | "blocked";

/** Which step leads from where to where. There is no other way to a state. An active task changes only by way of its attempt, so a person first gives that up. */
const STEPS = {
  /** By a person, who agrees to what the task will do, or to more attempts after the last one. */
  release: { from: ["draft", "failed"], to: "ready" },
  /** With another contract. Any other new revision needs the same states, and changes none. */
  revise: { from: ["draft", "ready", "review", "accepted", "failed"], to: "draft" },
  cancel: { from: ["draft", "ready", "review", "failed"], to: "cancelled" },
  /** Leaves nothing. */
  delete: { from: ["draft", "ready", "review", "accepted", "failed", "cancelled"], to: null },
  /** By whoever claims it, in the transaction that makes the attempt. The next three end that attempt. */
  claim: { from: ["ready"], to: "active" },
  /** By a person, who gives the attempt up, or because it could not begin. */
  giveBack: { from: ["active"], to: "ready" },
  /** By the attempt itself, which says that it failed, or by reconciling, when it is known to be over. */
  interrupt: { from: ["active"], to: "ready" },
  /** Instead of the two before, when the limits leave no room for another attempt. */
  exhaust: { from: ["active"], to: "failed" },
  /** By the attempt itself, whose run has ended without a fault. Whether the work is right is for the review. */
  finish: { from: ["active"], to: "review" },
  /** By a person, for one result. */
  accept: { from: ["review"], to: "accepted" },
  /** By a person, who says what is missing. */
  sendBack: { from: ["review"], to: "ready" },
  /** Instead of that, when the limits leave no room for another attempt. */
  sendBackLast: { from: ["review"], to: "failed" },
  /** By a person: the last attempt has made something already that may do for the task as it says now, so nobody has to try again. */
  takeUp: { from: ["ready", "failed"], to: "review" },
} as const satisfies Record<string, { from: readonly StoredState[]; to: StoredState | null }>;
export type TaskStep = keyof typeof STEPS;

/** Where a step leads from here. Throws when it is not allowed. */
export function stepFrom<S extends TaskStep>(state: StoredState, step: S): (typeof STEPS)[S]["to"] {
  const { from, to } = STEPS[step];
  if (!(from as readonly StoredState[]).includes(state)) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "task.stepNotAllowed" }] }, { message: `This task is ${state}. ${step} is not possible from there.` });
  return to;
}

/** What a task lacks before it can be released, besides what it waits for. */
export const LACKS = ["scope", "criterion", "limits"] as const;
/** `room`: its attempts have used up its limits. */
export type Lack = (typeof LACKS)[number] | "room";
export function lacksOf({ allowedChanges, criteria, limits }: TaskContent): Lack[] {
  const has = { scope: allowedChanges.length > 0, criterion: criteria.length > 0, limits: limits !== null };
  return LACKS.filter((name) => !has[name]);
}
/** The same for a task that was attempted already, perhaps. */
export const lacksNow = ({ content, spent }: Pick<CurrentTask, "content" | "spent">): Lack[] =>
  [...lacksOf(content), ...(content.limits && shareOf(roomOf(content.limits, spent)) === null ? ["room" as const] : [])];

/** The state after a new revision. What was agreed to and proved belongs to the contract. */
export function stateAfterRevision(state: StoredState, before: TaskContent, after: TaskContent): StoredState {
  const changed = stepFrom(state, "revise");
  const isReleasedIncomplete = state === "ready" && lacksOf(after).length > 0;
  return isSameContract(before, after) && !isReleasedIncomplete ? state : changed;
}

/** A task as it is now, with its newest revision. */
export interface CurrentTask {
  taskId: StudioId<"task">;
  projectId: StudioId<"project">;
  createdAt: string;
  state: StoredState;
  stateVersion: number;
  revision: number;
  content: TaskContent;
  /** What counts against its limits so far, of all its attempts. */
  spent: Amounts;
  /** Of an accepted one: the result, and what of it another task can ask for. */
  accepted: { resultId: StudioId<"artifact">; commit: string; artifacts: ArtifactKind[] } | null;
}
/** The tasks of a project by their ID. */
export type Tasks = ReadonlyMap<string, CurrentTask>;

export interface Wait extends TaskDependency {
  /** Null when it was deleted. */
  title: string | null;
  /** `noArtifact`: accepted, but without the artifact: see `artifactsOf`. A cancelled or deleted one never comes, so a person has to revise the task that waits. */
  reason: "notAccepted" | "noArtifact" | "failed" | "cancelled" | "deleted";
}

/** What of the task's dependencies is not there. */
export function waitsOf({ content }: CurrentTask, tasks: Tasks): Wait[] {
  return content.dependencies.flatMap((dependency) => {
    const on = tasks.get(dependency.taskId);
    const reason = !on ? "deleted" : on.state === "failed" || on.state === "cancelled" ? on.state : on.state !== "accepted" ? "notAccepted" : dependency.type === "consumes" && !on.accepted?.artifacts.includes(dependency.artifactKind!) ? "noArtifact" : null;
    return reason === null ? [] : [{ ...dependency, title: on?.content.title ?? null, reason }];
  });
}

export const stateOf = (task: CurrentTask, tasks: Tasks): TaskState => (task.state === "ready" && waitsOf(task, tasks).length > 0 ? "blocked" : task.state);

/** The tasks that name this one, by their turn. */
export const dependentsOf = (taskId: string, tasks: Tasks): CurrentTask[] =>
  [...tasks.values()].filter(({ content }) => content.dependencies.some((dependency) => dependency.taskId === taskId)).sort(byTurn);

/** The specification's order (section 19): priority, then the older one, then the ID. */
const byTurn = (a: CurrentTask, b: CurrentTask): number =>
  TASK_PRIORITIES.indexOf(a.content.priority) - TASK_PRIORITIES.indexOf(b.content.priority) || compareCodeUnits(a.createdAt, b.createdAt) || compareCodeUnits(a.taskId, b.taskId);

/** Kahn's algorithm: each task after all that it depends on, and otherwise by its turn. What is not among `chosen` holds nobody up. */
export function inOrder(chosen: readonly CurrentTask[]): CurrentTask[] {
  const left = new Map(chosen.map((task) => [task.taskId, new Set<string>()]));
  const after = new Map<string, CurrentTask[]>();
  for (const task of chosen) {
    for (const { taskId } of task.content.dependencies) {
      if (!left.has(taskId)) continue;
      left.get(task.taskId)!.add(taskId);
      after.set(taskId, [...(after.get(taskId) ?? []), task]);
    }
  }
  const free = chosen.filter(({ taskId }) => left.get(taskId)!.size === 0).sort(byTurn);
  const ordered: CurrentTask[] = [];
  for (let task = free.shift(); task; task = free.shift()) {
    ordered.push(task);
    for (const next of new Set(after.get(task.taskId))) {
      const waiting = left.get(next.taskId)!;
      waiting.delete(task.taskId);
      if (waiting.size > 0) continue;
      const place = free.findIndex((other) => byTurn(next, other) < 0);
      free.splice(place < 0 ? free.length : place, 0, next);
    }
  }
  // No revision with a cycle is ever written.
  if (ordered.length < chosen.length) throw new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "Tasks depend on each other in a circle." });
  return ordered;
}

/** The shortest circle that these dependencies would close: from the task over what it depends on back to it. Null when there is none. */
export function cycleOf(taskId: StudioId<"task">, dependencies: readonly TaskDependency[], tasks: Tasks): StudioId<"task">[] | null {
  const cameFrom = new Map<string, StudioId<"task">>();
  const waiting: StudioId<"task">[] = [taskId];
  for (const id of waiting) {
    for (const { taskId: next } of id === taskId ? dependencies : tasks.get(id)?.content.dependencies ?? []) {
      if (next === taskId) {
        const circle = [taskId];
        for (let at = id; at !== taskId; at = cameFrom.get(at)!) circle.unshift(at);
        return [taskId, ...circle];
      }
      if (cameFrom.has(next)) continue;
      cameFrom.set(next, id);
      waiting.push(next);
    }
  }
  return null;
}
