import type { MessageKey } from "@/lib/i18n/types";
import { FOUND, OWN, VERSION, isNotHigher, ruleKey, type KeepDraft, type Missing } from "./keep-form";
import type { SetFinding, SetLook, SetWords, WorkflowOrder } from "./studio-client";

// Tasks that are to be kept as a workflow (M6-ADR-0079): a draft like that of
// files (keep-form.ts), with tasks in their place, and how it goes together
// with what Studio says of them.

/** What becomes of these tasks is Studio's to find out, so that nobody is asked. */
export const newWorkflow = (tasks: readonly { id: string; title: string }[], name: string): Partial<KeepDraft> => ({ resource: FOUND, tasks: tasks.map(({ id }) => id), name });

/** What Studio is asked about: a workflow to make a new version of, null for a new one, nothing when it is to find out. */
export const targetOf = ({ resource }: Pick<KeepDraft, "resource">): { resource?: string | null } => (resource === FOUND ? {} : { resource: resource === OWN ? null : resource });

export interface WorkflowState {
  words: SetWords;
  missing: Missing[];
  isSame: boolean;
}
export function workflowStateOf({ last, next, isSame }: SetLook, { said }: Pick<KeepDraft, "said">): WorkflowState {
  const words = { name: said.name ?? last?.words.name ?? "", description: said.description ?? last?.words.description ?? "", version: said.version ?? (next ? next.isOtherShape ? next.minor : next.patch : "1.0.0") };
  const version = words.version.trim();
  const missing = ([
    ["name", words.name.trim() === ""], ["description", words.description.trim() === ""], ["version", !VERSION.test(version)], ["higher", VERSION.test(version) && last !== null && isNotHigher(version, last.words.version)],
  ] as const).flatMap(([name, isMissing]) => (isMissing ? [name] : []));
  return { words, missing, isSame: isSame && words.name === last?.words.name && words.description === last.words.description };
}

/** Exactly what the page shows. Only when nothing is missing. */
export function workflowOrder(draft: KeepDraft, { last, tree, basis, tasks }: SetLook, { words }: WorkflowState): WorkflowOrder {
  return {
    action: "workflow", tasks: tasks.map(({ taskId }) => taskId), target: last?.resource ?? null, resource: last ? last.resource.split("/")[1] : draft.id, tree, basis, leaveOut: draft.leavesOut === true,
    words: { name: words.name.trim(), description: words.description.trim(), version: words.version.trim() },
  };
}

const FIELDS: Record<SetFinding["field"], MessageKey> = { title: "studio.task.title", objective: "studio.task.what", inputs: "studio.task.inputs", allowedChanges: "studio.task.where", criteria: "studio.task.how" };
/** The same about the same place is said once, by the task that it is in. */
export function placesOf(findings: readonly SetFinding[], { tasks }: Pick<SetLook, "tasks">): { key: string; title: string; field: MessageKey; line: number | null; why: MessageKey }[] {
  const titles = new Map(tasks.map(({ name, title }) => [name, title]));
  return findings.map(({ name, field, line, rule }) => ({ key: `${name} ${field} ${line} ${rule}`, title: titles.get(name) ?? "", field: FIELDS[field], line: field === "title" ? null : line, why: ruleKey({ path: "", rule }) }));
}
