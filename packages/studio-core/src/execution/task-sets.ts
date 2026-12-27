// Tasks with their order as a resource of the kind workflow, and drafts made
// from one in another project (M6-ADR-0079).
//
//   workflow.yaml       the steps, as for a start over a file (M4-ADR-0064)
//   tasks/<name>.yaml   what each task says, as `readTaskFile` reads it
//
// A set holds what a person has said, and nothing of the project that it is
// from: no ID, no attempt, no origin. One that comes from outside may hold
// anything, so all of it is checked before anything of it is shown, and nothing
// of it is ever run from here: a draft is all that comes of it.
//
// It is the person's own and may hold anything, so no error repeats it.

import { randomUUID } from "node:crypto";
import semver from "semver";
import { canonicalBytes, compareCodeUnits } from "#protocol/canonical.ts";
import { DEFAULT_DECODE_LIMITS } from "#protocol/decode.ts";
import { blobDigest, createTreeManifest, treeDigest } from "#protocol/digest.ts";
import { parseDocument, parseYamlDocument } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { type ResourceKey, type StudioId, createId, formatResourceKey, isId } from "#protocol/ids.ts";
import type { ReleaseRecord, ResourceManifest } from "#protocol/manifest.ts";
import { assertOutsideAttempt } from "#protocol/person.ts";
import type { TreeDigest } from "#protocol/schema/common.ts";
import { type WorkflowDocument, inStepOrder } from "#protocol/workflow.ts";
import type { ContentStore } from "#registry/content-store.ts";
import { type GivenDraft, type Layout, MAIN_ENTRY, madeEntries } from "#registry/draft.ts";
import { readableLibraries } from "#registry/grants.ts";
import { type KeptRelease, highest, publishGiven, publishedAs, restOf, sourceFor } from "#registry/keep.ts";
import { readResource } from "#registry/lifecycle.ts";
import { slugOf } from "#registry/new-draft.ts";
import { assertReader, hidden } from "#registry/projects.ts";
import { type OpenedRelease, openRelease } from "#registry/release-reader.ts";
import { readCatalog, readManifest } from "#registry/snapshot.ts";
import { ownSources, readSources } from "#registry/sources.ts";
import { yamlOf } from "#registry/studio.ts";
import { type OwnWords, REFUSED_TEXT, type TextRule, textScan } from "#registry/text-scan.ts";
import { NOTHING } from "#execution/attempt-rules.ts";
import { wordsOf } from "#execution/command-rules.ts";
import { keptExecution } from "#execution/database.ts";
import { type TaskContent, taskContent, taskFileOf, withoutWords } from "#execution/task-content.ts";
import { type CurrentTask, inOrder } from "#execution/task-rules.ts";
import { type SetOrigin, assertPerson, currentTasks, isFromSet, originsOf, writeTask } from "#execution/tasks.ts";
import { usualSteps } from "#execution/workflow-rules.ts";

const ENTRY = MAIN_ENTRY.workflow!;
/** The names of tasks have no "/" and no ".", so none leads anywhere else. */
const fileOf = (name: string) => `tasks/${name}.yaml`;
/** The same for one that is kept and one that is read, so that whatever is kept can be used. */
export const SET_LIMITS = { tasks: 100, bytes: 4 * 1024 * 1024 };

/** One task of a set, without a word on others. */
export interface SetTask {
  /** What the steps call it. */
  name: string;
  /** Its dependencies are empty: `after` says what comes first. */
  content: TaskContent;
  /** The tasks that have to be accepted before it, by their names. */
  after: string[];
}

const refusal = (rule: string, message: string, pointer = "") => new StudioError("INVALID_SCHEMA", { documentType: "Workflow", issues: [{ pointer, rule }] }, { message });
const tooLarge = () => new StudioError("BUDGET_EXCEEDED", { dimension: "workflow.size" }, { message: `A workflow has at most ${SET_LIMITS.tasks} tasks, and ${SET_LIMITS.bytes / 1024 / 1024} MB in all.` });

/** The tasks in their order. One waits for another when any step of it does: a draft knows no finer order, and so waits for nothing less than the file says. */
function tasksOf({ steps }: WorkflowDocument): Pick<SetTask, "name" | "after">[] {
  const taskOf = new Map(steps.map(({ stepId, task }) => [stepId, task]));
  const names = [...new Set(steps.map(({ task }) => task))];
  if (names.length > SET_LIMITS.tasks) throw tooLarge();
  const waiting = names.map((name) => ({ stepId: name, dependsOn: [...new Set(steps.flatMap(({ task, dependsOn = [] }) => (task === name ? dependsOn.map((id) => taskOf.get(id)!) : [])))].filter((other) => other !== name) }));
  const ordered = inStepOrder(waiting);
  if (!ordered) throw refusal("set.circle", "These tasks would wait for each other.", "/steps");
  return ordered.map(({ stepId, dependsOn }) => ({ name: stepId, after: dependsOn }));
}

/** Reads a set out of a release, or says why it is none. */
async function readSet({ manifest, tree, read }: Pick<OpenedRelease, "manifest" | "tree" | "read">): Promise<SetTask[]> {
  if (manifest.kind !== "workflow") throw refusal("set.otherKind", "This resource is no workflow.");
  const sizes = new Map(tree.entries.flatMap((entry) => (entry.type === "file" ? [[entry.path, entry.sizeBytes] as const] : [])));
  let left = SET_LIMITS.bytes;
  const document = async <T extends "Task" | "Workflow">(type: T, path: string, missing: string) => {
    const size = sizes.get(path);
    if (size === undefined) throw refusal("set.fileMissing", missing);
    left -= size;
    if (left < 0 || size > DEFAULT_DECODE_LIMITS.maxBytes) throw tooLarge();
    const chunks: Uint8Array[] = [];
    for await (const chunk of read(path)) chunks.push(chunk);
    try {
      return parseYamlDocument(type, Buffer.concat(chunks));
    } catch (error) {
      throw withoutWords(error, type);
    }
  };
  const steps = tasksOf(await document("Workflow", ENTRY, "This workflow has no steps."));
  const tasks: SetTask[] = [];
  for (const { name, after } of steps) {
    const content = taskContent(await document("Task", fileOf(name), "This workflow only has steps. The tasks that go with them are not in it."));
    if (content.dependencies.length > 0) throw refusal("set.dependencies", "A task of this workflow names tasks of another project. What comes first stands in workflow.yaml.");
    tasks.push({ name, content, after });
  }
  return tasks;
}

/** The files of a set. The same tasks always give the same. */
function filesOf(tasks: readonly SetTask[]): Layout {
  const steps = usualSteps(tasks.map(({ name, content: { criteria }, after }) => ({ name, hasChecks: criteria.some(({ kind }) => kind !== "manual"), dependsOn: after })));
  const made = new Map([[ENTRY, yamlOf("Workflow", parseDocument("Workflow", steps))], ...tasks.map(({ name, content }) => [fileOf(name), taskFileOf(content)] as const)].map(([path, text]) => [path, Buffer.from(text)] as const));
  const sizes = [...made.values()].map(({ length }) => length);
  if (sizes.some((size) => size > DEFAULT_DECODE_LIMITS.maxBytes) || sizes.reduce((sum, size) => sum + size, 0) > SET_LIMITS.bytes) throw tooLarge();
  return { into: "", made };
}

/** Where in a task something stands. `line`: of the objective its line, of paths and checks which one it is. */
export interface SetFinding { name: string; field: "title" | "objective" | "inputs" | "allowedChanges" | "criteria"; line: number; rule: TextRule }
/** Looks through what a task says, field by field, because a file folds lines and a person knows no file. */
function findingsIn({ name, content: { title, objective, inputs, allowedChanges, criteria } }: SetTask, own: OwnWords): SetFinding[] {
  const parts: [SetFinding["field"], string[]][] = [
    ["title", [title]], ["objective", [objective]], ["inputs", inputs], ["allowedChanges", allowedChanges],
    ["criteria", criteria.map((criterion) => [criterion.description, ...(criterion.kind === "command" ? [...criterion.run, wordsOf(criterion.run), criterion.directory ?? ""] : criterion.kind === "file" ? [criterion.path] : [])].join("\n"))],
  ];
  const found = parts.flatMap(([field, texts]) => texts.flatMap((text, index) => {
    const scan = textScan(own);
    scan.add(Buffer.from(text));
    return scan.marks().map(({ rule, line = 1 }): SetFinding => ({ name, field, rule, line: field === "objective" ? line : index + 1 }));
  }));
  return [...new Map(found.map((one) => [JSON.stringify(one), one])).values()];
}
/** Secrets, as for every file; and folders of this machine, which mean nothing in another project. */
const isStop = ({ rule }: SetFinding) => REFUSED_TEXT.has(rule) || rule === "private.path";

export interface SetWords { name: string; description: string; version: string }
const wordsIn = ({ version, metadata: { name, description } }: Pick<ResourceManifest, "version" | "metadata">): SetWords => ({ name, description, version });
const isSame = (one: unknown, other: unknown) => blobDigest(canonicalBytes(one)) === blobDigest(canonicalBytes(other));

export interface TaskSetOptions {
  studioRoot: string;
  store: ContentStore;
  projectId: StudioId<"project">;
}
export interface LookAtSetOptions extends TaskSetOptions {
  /** Whatever has become of them. Their order here means nothing. */
  tasks: readonly string[];
  /** The workflow to make a new version of; null for a new one. Without it, the one that all of these were made from. */
  resource?: ResourceKey | null;
  own: OwnWords;
}
export interface TaskSetLook {
  /** In their order. */
  tasks: (Pick<SetTask, "name" | "after"> & { taskId: StudioId<"task">; title: string })[];
  /** What tasks wait for that is not among them, and would not be in the workflow. `title` is null for one that was deleted. */
  outside: { name: string; title: string | null }[];
  /** What keeps it from being published, and what a person should look at. */
  problems: SetFinding[];
  remarks: SetFinding[];
  last: { key: ResourceKey; words: SetWords } | null;
  /** The workflows that this could be a new version of. */
  known: { key: ResourceKey; name: string }[];
  /** The numbers to choose from for a new version: when tasks come or go, or wait for others, and otherwise. */
  next: { minor: string; patch: string; isOtherShape: boolean } | null;
  /** Nothing in the files is new. */
  isSame: boolean;
  /** Comes along from the version before. */
  carried: Pick<ResourceManifest, "dependencies" | "permissionsRequested">;
  tree: TreeDigest;
  /** Of all that is published and is not among the words. */
  basis: string;
}

interface Packed { look: TaskSetLook; layout: Layout; last: { manifest: ResourceManifest; record: ReleaseRecord } | null }
async function pack({ studioRoot, store, projectId, tasks: wanted, resource, own }: LookAtSetOptions): Promise<Packed> {
  if (!isId("project", projectId)) throw invalid([{ pointer: "/projectId", rule: "id.invalid" }], "ProjectId");
  if (wanted.length === 0 || new Set(wanted).size !== wanted.length) throw invalid([{ pointer: "/tasks", rule: "tasks.duplicate" }], "Workflow");
  if (wanted.length > SET_LIMITS.tasks) throw tooLarge();
  await assertReader(studioRoot, projectId);
  const found = await keptExecution.read(studioRoot, (handle) => {
    const all = currentTasks(handle, projectId);
    const chosen = wanted.map((id) => { const task = all.get(id); if (!task) throw hidden(); return task; });
    return { all, chosen: inOrder(chosen), origins: originsOf(handle, projectId) };
  });
  if (!found) throw hidden();
  const { all, chosen, origins } = found;
  const nameOf = new Map<string, string>(chosen.map(({ taskId }, index) => [taskId, `task-${index + 1}`]));
  const outside: TaskSetLook["outside"] = [];
  const tasks = chosen.map(({ taskId, content }): SetTask => {
    const name = nameOf.get(taskId)!;
    const first = [...new Set(content.dependencies.map((dependency) => dependency.taskId as string))];
    outside.push(...first.filter((id) => !nameOf.has(id)).map((id) => ({ name, title: all.get(id)?.content.title ?? null })));
    return { name, content: { ...content, dependencies: [] }, after: first.flatMap((id) => nameOf.get(id) ?? []).sort((a, b) => Number(a.slice(5)) - Number(b.slice(5))) };
  });
  const layout = filesOf(tasks);
  const tree = treeDigest(createTreeManifest(madeEntries(layout)));

  // A workflow that may be changed from here: in a library that this project may read, and that the person publishes to.
  const [sources, readable] = [await readSources(studioRoot), await readableLibraries(studioRoot, projectId)];
  const mayPublish = ({ libraryId }: ResourceKey) => readable.has(libraryId) && sourceFor(sources, libraryId, projectId) !== undefined;
  const { releases } = await readCatalog({ studioRoot, store });
  const known = new Map<string, TaskSetLook["known"][number]>();
  for (const { lifecycle, manifest: { kind, identity: { libraryId, resourceId }, metadata: { name } } } of releases) {
    const key = { libraryId, resourceId };
    if (kind === "workflow" && ["published", "deprecated"].includes(lifecycle) && mayPublish(key)) known.set(formatResourceKey(key), { key, name });
  }
  const from = new Set(chosen.map(({ taskId }) => { const origin = origins.get(taskId); return isFromSet(origin) ? formatResourceKey(origin) : ""; }));
  const [only] = from;
  const key = resource !== undefined ? resource : from.size === 1 ? known.get(only)?.key ?? null : null;
  if (resource && !known.has(formatResourceKey(resource))) throw hidden();
  const newest = key && highest((await readResource(studioRoot, key)).releases);
  const last = newest ? { manifest: await readManifest(store, newest.entry), record: newest.entry.record } : null;

  // One that cannot be read, made by hand, is another in any case.
  const before = last && await openRelease({ studioRoot, store, projectId, release: { ...key!, version: last.record.version } }).then(readSet).catch((error: unknown) => { if (error instanceof StudioError) return []; throw error; });
  const shapeOf = (some: readonly SetTask[]) => some.map(({ after }) => after.map((name) => some.findIndex((one) => one.name === name)).sort());
  const findings = tasks.flatMap((task) => findingsIn(task, own));
  const rest = restOf(last?.manifest ?? null);
  return {
    layout, last, look: {
      tasks: tasks.map(({ name, after }, index) => ({ name, after, taskId: chosen[index].taskId, title: chosen[index].content.title })), outside, problems: findings.filter(isStop), remarks: findings.filter((one) => !isStop(one)),
      last: last && { key: key!, words: wordsIn(last.manifest) }, known: [...known.values()].sort((a, b) => a.name.localeCompare(b.name, "en") || compareCodeUnits(formatResourceKey(a.key), formatResourceKey(b.key))),
      next: last && { minor: semver.inc(last.record.version, "minor")!, patch: semver.inc(last.record.version, "patch")!, isOtherShape: !isSame(shapeOf(before!), shapeOf(tasks)) },
      isSame: last?.manifest.treeDigest === tree, carried: { dependencies: rest.carried.dependencies!, permissionsRequested: rest.carried.permissionsRequested! },
      tree, basis: blobDigest(canonicalBytes({ tree, last: last?.record.revisionDigest ?? null, rest, outside: outside.map(({ name }) => name) })),
    },
  };
}

/** What these tasks would be as a workflow in the person's own library. Writes nothing. */
export const lookAtTaskSet = async (options: LookAtSetOptions): Promise<TaskSetLook> => (await pack(options)).look;

export interface PublishSetOptions extends LookAtSetOptions {
  resource: ResourceKey | null;
  /** The ID of a new one, or that of `resource`. */
  resourceId: StudioId<"resource">;
  words: SetWords;
  /** Of the look that was shown. */
  tree: string;
  basis: string;
  /** The person knows that what stands in `outside` is not in it. */
  leaveOut?: boolean;
}

/** Publishes exactly what a look has shown, or nothing. Safe to send again: whoever does not get the answer finds the same release, whatever has become of the tasks. */
export async function publishTaskSet({ resourceId, words, tree, basis, leaveOut = false, ...options }: PublishSetOptions): Promise<KeptRelease> {
  assertOutsideAttempt();
  const { studioRoot, store, projectId, resource } = options;
  for (const name of ["name", "description"] as const) if (words[name].trim() === "") throw invalid([{ pointer: `/words/${name}`, rule: "text.blank" }], "Words");
  if (!isId("resource", resourceId) || (resource && resource.resourceId !== resourceId)) throw invalid([{ pointer: "/resourceId", rule: "id.invalid" }], "Workflow");
  await assertReader(studioRoot, projectId);
  const libraryId = resource?.libraryId ?? ownSources(await readSources(studioRoot))[0]?.libraryId;
  if (libraryId) {
    if (!(await readableLibraries(studioRoot, projectId)).has(libraryId)) throw hidden();
    const known = await publishedAs({ studioRoot, store, key: { libraryId, resourceId }, version: words.version, isNew: !resource }, (manifest) => manifest.kind === "workflow" && manifest.treeDigest === tree && isSame(wordsIn(manifest), words));
    if (known) return known;
  }
  const { look, layout, last } = await pack(options);
  if (look.tree !== tree || look.basis !== basis) throw new StudioError("PLAN_STALE", { changed: ["files"] }, { message: "Something that would be published has changed. Look at it again." });
  if (look.problems.length > 0) throw refusal("set.private", "A task holds a secret, or a folder of this machine.");
  if (look.outside.length > 0 && !leaveOut) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "set.outside" }] }, { message: "A task waits for one that is not among them." });
  if (last && look.isSame && isSame({ ...wordsIn(last.manifest), version: "" }, { ...words, version: "" })) return { status: "unchanged", record: last.record };

  const { carried, main } = restOf(last?.manifest ?? null);
  const license = { ...last?.manifest.license ?? { status: "unknown" as const } };
  // Of the one before only what is said is taken along, so nothing may point at another file of it.
  delete license.file;
  const slug = last?.manifest.identity.slug ?? (slugOf(words.name) || `workflow-${resourceId.slice(-4)}`);
  const given = (library: StudioId<"library">): GivenDraft => ({
    paths: [], layout, treeDigest: look.tree,
    manifest: {
      ...carried, schemaVersion: 1, kind: "workflow", identity: { libraryId: library, resourceId, slug }, version: words.version as ReleaseRecord["version"], metadata: { ...carried.metadata!, name: words.name, description: words.description },
      entrypoints: { [main ?? "workflow"]: ENTRY }, dependencies: carried.dependencies ?? [], permissionsRequested: carried.permissionsRequested ?? [], license,
    },
  });
  return publishGiven({ studioRoot, store, projectId, libraryId, directory: "", given });
}

export interface OpenSetOptions extends TaskSetOptions { release: ResourceKey & { version: string } }
export interface TaskSet {
  record: ReleaseRecord;
  name: string;
  tasks: SetTask[];
  /** The sets of drafts that this project has of it already, the first one first: from which version, and how many of its tasks are not given up. */
  made: { setId: string; version: string; tasks: number }[];
}
/** What a workflow of the library would bring into this project. Writes nothing. */
export async function openTaskSet({ studioRoot, store, projectId, release }: OpenSetOptions): Promise<TaskSet> {
  if (!isId("project", projectId)) throw invalid([{ pointer: "/projectId", rule: "id.invalid" }], "ProjectId");
  await assertReader(studioRoot, projectId);
  const { libraryId, resourceId, version } = release;
  const opened = await openRelease({ studioRoot, store, projectId, release: { libraryId, resourceId, version } as OpenedRelease["record"] });
  const tasks = await readSet(opened);
  const made = new Map<string, TaskSet["made"][number]>();
  await keptExecution.read(studioRoot, (handle) => {
    const all = currentTasks(handle, projectId);
    for (const [taskId, origin] of originsOf(handle, projectId)) {
      if (!isFromSet(origin) || origin.libraryId !== libraryId || origin.resourceId !== resourceId || all.get(taskId)?.state === "cancelled") continue;
      made.set(origin.setId, { setId: origin.setId, version: origin.version, tasks: (made.get(origin.setId)?.tasks ?? 0) + 1 });
    }
  });
  return { record: opened.record, name: opened.manifest.metadata.name, tasks, made: [...made.values()] };
}

/** As a file has it: limits that nobody has set are not there. */
const withoutNull = ({ limits, ...content }: TaskContent) => ({ ...content, ...(limits ? { limits } : {}) });

export interface TaskDrafting {
  isWritten: boolean;
  /** In their order. */
  tasks: { taskId: StudioId<"task">; title: string }[];
}
/**
 * Makes a draft of each task of a workflow, all or none, that wait for each
 * other as it says. They are the person's own from then on: no later version
 * of the workflow changes them, and nothing is released or begun by this.
 */
export async function draftTaskSet({ by, apply = false, ...options }: OpenSetOptions & { by: "human"; apply?: boolean }): Promise<TaskDrafting> {
  assertPerson(by);
  const { studioRoot, projectId } = options;
  const { record: { libraryId, resourceId, version }, name, tasks } = await openTaskSet(options);
  const origin: SetOrigin = { setId: randomUUID(), libraryId, resourceId, version, name };
  const idOf = new Map(tasks.map((task) => [task.name, createId("task")]));
  const now = Date.now();
  const drafts = tasks.map(({ name: own, content, after }, index): CurrentTask => ({
    // One after the other, so that those which do not wait for each other keep their order, too.
    taskId: idOf.get(own)!, projectId, createdAt: new Date(now + index).toISOString(), state: "draft", stateVersion: 1, revision: 1, spent: NOTHING, accepted: null,
    content: taskContent({ schemaVersion: 1, ...withoutNull(content), dependencies: after.map((first) => ({ taskId: idOf.get(first)!, type: "requires" })) }),
  }));
  if (apply) await keptExecution.change(studioRoot, (handle) => { for (const draft of drafts) writeTask(handle, draft, origin); });
  return { isWritten: apply, tasks: drafts.map(({ taskId, content: { title } }) => ({ taskId, title })) };
}
