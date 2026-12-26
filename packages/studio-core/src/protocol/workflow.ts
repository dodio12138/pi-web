// The steps of a workflow and their order, as a file (specification, section 20;
// M4-ADR-0064). It names its tasks by words of its own, and whoever starts it
// says which tasks these are, so the same file can be used again elsewhere.
//
// Nothing in it is ever evaluated: no conditions, no templates, no commands.

import { Type, type Static } from "typebox";
import { SchemaVersionSchema, withRule } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { oneOf } from "#protocol/task.ts";

/**
 * - `agentTask`: one attempt at the task, and a result of it.
 * - `verification`: Studio runs what the task's criteria name.
 * - `humanReview`: a person accepts it. Every task ends with this.
 */
export const STEP_KINDS = ["agentTask", "verification", "humanReview"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

const NameSchema = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
const StepSchema = strictObject({
  stepId: NameSchema,
  kind: oneOf(STEP_KINDS),
  task: NameSchema,
  /** Steps that have to be done before this one begins. */
  dependsOn: Type.Optional(withRule(Type.Array(NameSchema, { maxItems: 300 }), "step.duplicateDependency", (names) => new Set(names).size === names.length)),
});
export type WorkflowStep = Static<typeof StepSchema>;

/** Each step after all that it depends on, otherwise as they are written. Null when some wait for each other in a circle. */
export function inStepOrder<S extends Pick<WorkflowStep, "stepId" | "dependsOn">>(steps: readonly S[]): S[] | null {
  const ordered: S[] = [];
  const done = new Set<string>();
  while (ordered.length < steps.length) {
    const next = steps.find(({ stepId, dependsOn = [] }) => !done.has(stepId) && dependsOn.every((name) => done.has(name)));
    if (!next) return null;
    done.add(next.stepId);
    ordered.push(next);
  }
  return ordered;
}

const hasKnownNames = (steps: readonly WorkflowStep[]) => steps.every(({ dependsOn = [] }) => dependsOn.every((name) => steps.some(({ stepId }) => stepId === name)));
/** Each task is worked on once, then checked at most once, and looked at by a person once at the end. */
function isWhole(steps: readonly WorkflowStep[]): boolean {
  const before = (from: WorkflowStep): Set<string> => {
    const found = new Set<string>();
    for (const waiting = [...from.dependsOn ?? []]; waiting.length > 0;) {
      const name = waiting.pop()!;
      if (found.has(name)) continue;
      found.add(name);
      waiting.push(...steps.find(({ stepId }) => stepId === name)?.dependsOn ?? []);
    }
    return found;
  };
  return [...new Set(steps.map(({ task }) => task))].every((task) => {
    const own = STEP_KINDS.map((kind) => steps.filter((step) => step.task === task && step.kind === kind));
    if (own[0].length !== 1 || own[1].length > 1 || own[2].length !== 1) return false;
    const line = own.flat();
    return line.every((step, index) => index === 0 || before(step).has(line[index - 1].stepId));
  });
}

export const WorkflowSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  steps: withRule(withRule(withRule(withRule(
    Type.Array(StepSchema, { minItems: 1, maxItems: 300 }), "step.duplicateId", (steps) => new Set(steps.map(({ stepId }) => stepId)).size === steps.length,
  ), "step.unknownDependency", hasKnownNames), "step.circle", (steps) => !hasKnownNames(steps) || inStepOrder(steps) !== null), "step.taskNotWhole", isWhole),
});
export type WorkflowDocument = Static<typeof WorkflowSchema>;
