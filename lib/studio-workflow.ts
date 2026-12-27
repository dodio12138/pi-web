// Tasks as a workflow of the library, and what one holds, for the page (fork
// only, M6-ADR-0079). Runs in lib/studio-tasks-child.ts and nowhere else. The
// server may import its types. Making drafts of one is an order like any other
// of the tasks, because it writes into their database.

// @ts-expect-error TS5097: Node needs the extension.
import { type StudioId, formatResourceKey, parseResourceKey } from "../packages/studio-core/src/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { type SetFinding, type SetWords, type TaskContent, type TaskSet, type TaskSetLook, lookAtTaskSet, marksOf, openTaskSet, publishTaskSet, shownText, wordsOf } from "../packages/studio-core/src/execution/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { openDiskStore } from "../packages/studio-core/src/registry/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { type KeepDone, own } from "./studio-keep.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { seen, seenName } from "./studio-seen.ts";
import type { TaskCommand } from "./studio-tasks-child";

export type SetQuery =
  /** What these tasks would be. `resource`: null for a new one, and nothing for the one that they were made from. */
  | { action: "look"; tasks: string[]; resource?: string | null }
  /** What a workflow holds. */
  | { action: "read"; resource: string; version: string };
/** `target`: the workflow to make a new version of. `resource`: its ID, or that of a new one, which the page has made up. */
export interface SetOrder { action: "publish"; tasks: string[]; target: string | null; resource: string; words: SetWords; tree: string; basis: string; leaveOut: boolean }
export type SetRequest = { set: SetQuery | SetOrder; studioRoot: string; projectId: StudioId<"project">; /** The project's folder. */ root: string };

export type SetLook = Omit<TaskSetLook, "last" | "known"> & { last: { resource: string; words: SetWords } | null; known: { resource: string; name: string }[] };
export interface SetView {
  tasks: { name: string; after: string[]; /** With every character to be seen, and without its commands, which stand beside it. */ content: TaskContent; commands: TaskCommand[] }[];
  made: TaskSet["made"];
}
export type { SetFinding, SetWords };

export const isSetRequest = (request: object): request is SetRequest => "set" in request;
export const releaseOf = ({ resource, version }: { resource: string; version: string }) => ({ ...parseResourceKey(resource), version });

/** The commands of a task's checks, whole and with what a person should know of each. */
export const commandsOf = ({ criteria }: Pick<TaskContent, "criteria">): TaskCommand[] => criteria.flatMap((criterion) => {
  if (criterion.kind !== "command") return [];
  const text = wordsOf(criterion.run);
  return [{ id: criterion.criterionId, text: shownText(text), directory: shownText(criterion.directory ?? ""), seconds: criterion.timeoutSeconds, marks: marksOf(text) }];
});
/** What a task says, for the page: somebody else may have written it. Its commands are not in it: see `commandsOf`. */
export const seenContent = ({ title, objective, inputs, allowedChanges, criteria, ...rest }: TaskContent): TaskContent => ({
  ...rest, title: seenName(title), objective: seen(objective), inputs: inputs.map(seenName), allowedChanges: allowedChanges.map(seenName),
  criteria: criteria.flatMap((criterion) => (criterion.kind === "command" ? [] : [{ ...criterion, description: seen(criterion.description), ...(criterion.kind === "file" ? { path: seenName(criterion.path) } : {}) }])),
});

export async function setWork({ set, studioRoot, projectId, root }: SetRequest): Promise<SetLook | SetView | KeepDone> {
  const at = { studioRoot, projectId, store: openDiskStore(studioRoot) };
  if (set.action === "read") {
    const { tasks, made } = await openTaskSet({ ...at, release: releaseOf(set) });
    return { tasks: tasks.map(({ name, after, content }) => ({ name, after, content: seenContent(content), commands: commandsOf(content) })), made };
  }
  if (set.action === "look") {
    const { last, known, tasks, outside, ...look } = await lookAtTaskSet({ ...at, tasks: set.tasks, own: own(root), ...(set.resource === undefined ? {} : { resource: set.resource === null ? null : parseResourceKey(set.resource) }) });
    return { ...look, tasks: tasks.map((task) => ({ ...task, title: seenName(task.title) })), outside: outside.map(({ name, title }) => ({ name, title: title && seenName(title) })), last: last && { resource: formatResourceKey(last.key), words: last.words }, known: known.map(({ key, name }) => ({ resource: formatResourceKey(key), name: seenName(name) })) };
  }
  const { tasks, target, resource, words, tree, basis, leaveOut } = set;
  const { status, record } = await publishTaskSet({ ...at, tasks, resource: target === null ? null : parseResourceKey(target), resourceId: resource as StudioId<"resource">, words, tree, basis, leaveOut, own: own(root) });
  return { status, resource: formatResourceKey(record), version: record.version };
}
