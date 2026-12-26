// The tasks of the projects (M4-ADR-0047, 0048): writing one down, changing it,
// releasing, cancelling and deleting it, and what can be started now. Nothing
// runs here, also not the commands that a task names. Claiming one is in
// attempts.ts.
//
// A task's text is the person's own and may hold anything, so no error repeats it.

import { type ReadHandle, type WriteHandle, keptExecution } from "#execution/database.ts";
import { noteDeletion } from "#execution/deletions.ts";
import { type Amounts, NOTHING } from "#execution/attempt-rules.ts";
import { ATTEMPT_VARIABLE } from "#execution/processes.ts";
import { type TaskContent, isSame, isSameContract, taskContent } from "#execution/task-content.ts";
import {
  type CurrentTask, type Lack, type StoredState, type TaskState, type Tasks, type Wait, cycleOf, dependentsOf, inOrder, lacksNow, stateAfterRevision, stateOf, stepFrom, waitsOf,
} from "#execution/task-rules.ts";
import { MAX_ISSUES, StudioError, invalid } from "#protocol/errors.ts";
import { createId, isId, type StudioId } from "#protocol/ids.ts";
import type { TaskDependency } from "#protocol/task.ts";
import { assertReader, hidden } from "#registry/projects.ts";

/**
 * Only a person writes tasks and answers questions in this version. Whoever
 * calls has to say that it is one: a claim, and no proof (UI-ADR-0045). What was
 * started for an attempt is none. That stops an accident only: a program can
 * take the variable away (M4-ADR-0057).
 */
export function assertPerson(by: "human"): void {
  if (process.env[ATTEMPT_VARIABLE]) throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This was started by an attempt at a task, and only a person outside of it may do that." });
  if (by !== "human") throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "Only a person writes, releases, claims, cancels or deletes tasks." });
}

export const damaged = (cause?: unknown) => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "A task is damaged.", cause });

interface RevisionRow { task_id: StudioId<"task">; revision: number; recorded_at: string; content: string }
interface EdgeRow { task_id: string; revision: number; type: TaskDependency["type"]; target_id: StudioId<"task">; artifact_kind: TaskDependency["artifactKind"] | null }

/** Reads revisions back with their dependencies. What was right when it was written is not judged again by the rules of today. */
function contentReader(edges: readonly EdgeRow[]): (row: RevisionRow) => TaskContent {
  const known = new Map<string, TaskDependency[]>();
  for (const { task_id: id, revision, type, target_id: taskId, artifact_kind: artifactKind } of edges) {
    const key = `${id} ${revision}`;
    if (!known.has(key)) known.set(key, []);
    known.get(key)!.push({ taskId, type, ...(artifactKind === null ? {} : { artifactKind }) });
  }
  return ({ task_id: id, revision, content }) => {
    try {
      return { ...JSON.parse(content) as Omit<TaskContent, "dependencies">, dependencies: known.get(`${id} ${revision}`) ?? [] };
    } catch (error) {
      throw damaged(error);
    }
  };
}

type TaskRow = { task_id: StudioId<"task">; project_id: StudioId<"project">; created_at: string; state: StoredState; state_version: number };
const NEWEST = "revision = (SELECT max(revision) FROM task_revisions AS newest WHERE newest.task_id = tasks.task_id)";

/** All tasks of a project as they are now; with `null` those of every project. */
export function currentTasks(handle: ReadHandle, projectId: StudioId<"project"> | null): Tasks {
  const [where, params] = projectId === null ? ["", []] : [" WHERE project_id = ?", [projectId]];
  const contentOf = contentReader(handle.all<EdgeRow>(`SELECT task_edges.* FROM tasks JOIN task_edges ON task_edges.task_id = tasks.task_id AND ${NEWEST}${where} ORDER BY task_edges.task_id, ord`, ...params));
  const rows = handle.all<TaskRow & Omit<RevisionRow, "revision"> & { revision: number | null }>(
    `SELECT tasks.*, revision, content FROM tasks LEFT JOIN task_revisions ON task_revisions.task_id = tasks.task_id AND ${NEWEST}${where}`, ...params);
  const spent = new Map<string, Amounts>();
  // What nobody knows counts as all that was set aside for it.
  for (const { task_id: id, dimension, counted } of handle.all<{ task_id: string; dimension: keyof Amounts; counted: number }>(`
    SELECT task_id, dimension, sum(coalesce(used, reserved)) AS counted FROM reservations JOIN attempts USING (attempt_id)${where} GROUP BY task_id, dimension`, ...params)) {
    spent.set(id, { ...spent.get(id) ?? NOTHING, [dimension]: counted });
  }
  return new Map(rows.map((row) => {
    if (row.revision === null) throw damaged();
    const { revision } = row;
    return [row.task_id, { taskId: row.task_id, projectId: row.project_id, createdAt: row.created_at, state: row.state, stateVersion: row.state_version, revision, content: contentOf({ ...row, revision }), spent: spent.get(row.task_id) ?? NOTHING }];
  }));
}

/** What one revision of a task says. */
export function revisionOf(handle: ReadHandle, taskId: string, revision: number): TaskContent {
  const row = handle.get<RevisionRow>("SELECT task_id, revision, recorded_at, content FROM task_revisions WHERE task_id = ? AND revision = ?", taskId, revision);
  if (!row) throw damaged();
  return contentReader(handle.all<EdgeRow>("SELECT * FROM task_edges WHERE task_id = ? AND revision = ? ORDER BY ord", taskId, revision))(row);
}

export interface TaskRequest {
  studioRoot: string;
  /** For whom: a project sees and changes only its own tasks. `null` is the owner of the Studio, and has to be written out. */
  projectId: StudioId<"project"> | null;
  taskId: StudioId<"task">;
}

/**
 * The one place that decides who may see and change a task: its project, and
 * `null`, the Studio's owner. A grant between projects opens libraries and no
 * task (M1-ADR-0027). It comes with the other tasks of its project.
 */
export function taskFor(handle: ReadHandle, taskId: string, projectId: StudioId<"project"> | null): { task: CurrentTask; tasks: Tasks } {
  const row = isId("task", taskId) ? handle.get<Pick<TaskRow, "project_id">>("SELECT project_id FROM tasks WHERE task_id = ?", taskId) : undefined;
  if (!row || (projectId !== null && row.project_id !== projectId)) throw hidden();
  const tasks = currentTasks(handle, row.project_id);
  return { task: tasks.get(taskId)!, tasks };
}

/** A task that names another one, and what a change of that one does to it. */
export interface Dependent {
  taskId: StudioId<"task">;
  title: string;
  before: TaskState;
  after: TaskState;
}

function dependentsAfter(tasks: Tasks, taskId: string, next: CurrentTask | null): Dependent[] {
  const after = new Map(tasks);
  if (next) after.set(taskId, next);
  else after.delete(taskId);
  return dependentsOf(taskId, tasks).map((task) => ({ taskId: task.taskId, title: task.content.title, before: stateOf(task, tasks), after: stateOf(task, after) }));
}

export interface TaskChange {
  /** `refused`: what was asked for is understood, but `lacks` or `cycle` says why it cannot be. */
  status: "changed" | "unchanged" | "refused";
  isWritten: boolean;
  /** Null for a task that is not written yet. */
  taskId: StudioId<"task"> | null;
  projectId: StudioId<"project">;
  /** From here on as they are after the change, or would be. */
  revision: number;
  stateVersion: number;
  state: TaskState;
  content: TaskContent;
  /** What it still needs before it can be released. */
  lacks: Lack[];
  waitsFor: Wait[];
  /** The state before, or null for a new task. */
  previous: TaskState | null;
  /** What was agreed to and proved for the revision before does not count for this one. */
  isNewContract: boolean;
  /** The tasks that name this one. */
  dependents: Dependent[];
  /** The tasks of the circle that would be closed, from this one to this one. */
  cycle: { taskId: StudioId<"task">; title: string }[] | null;
}

/** Answers with a task as it is after a change. */
function answer(status: TaskChange["status"], tasks: Tasks, before: CurrentTask | null, next: CurrentTask, more: Partial<TaskChange> = {}): TaskChange {
  const { taskId, projectId, revision, stateVersion, content } = next;
  return {
    status, isWritten: false, taskId: before && taskId, projectId, revision, stateVersion, state: stateOf(next, tasks), content, lacks: lacksNow(next), waitsFor: waitsOf(next, tasks),
    previous: before && stateOf(before, tasks), isNewContract: false, dependents: before ? dependentsAfter(tasks, taskId, next) : [], cycle: null, ...more,
  };
}

/** One of another project, a deleted one or none at all: the answer is the same. One that was there before may stay, so that something else can be changed. */
function assertDependencies(tasks: Tasks, { dependencies }: TaskContent, before?: TaskContent): void {
  const isKnown = ({ taskId }: TaskDependency) => tasks.has(taskId) || before?.dependencies.some((old) => old.taskId === taskId);
  const issues = dependencies.flatMap((dependency, index) => (isKnown(dependency) ? [] : [{ pointer: `/dependencies/${index}/taskId`, rule: "dependency.notInProject" }]));
  if (issues.length > 0) throw invalid(issues.slice(0, MAX_ISSUES), "Task");
}

export const changedMeanwhile = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "task.changed" }] }, { message: "This task has another revision by now. Look at it again." });

function writeRevision(handle: WriteHandle, { taskId, revision, content: { dependencies, ...content } }: CurrentTask): void {
  handle.run("INSERT INTO task_revisions (task_id, revision, author, recorded_at, content) VALUES (?, ?, 'human', ?, ?)", taskId, revision, new Date().toISOString(), JSON.stringify(content));
  for (const [index, { type, taskId: target, artifactKind = null }] of dependencies.entries()) {
    handle.run("INSERT INTO task_edges (task_id, revision, ord, type, target_id, artifact_kind) VALUES (?, ?, ?, ?, ?, ?)", taskId, revision, index, type, target, artifactKind);
  }
}

/** Moves a task from the version that was decided on, and from no other. */
export function writeState(handle: WriteHandle, before: CurrentTask, { state, stateVersion }: CurrentTask): void {
  const moved = handle.run("UPDATE tasks SET state = ?, state_version = ? WHERE task_id = ? AND state = ? AND state_version = ?", state, stateVersion, before.taskId, before.state, before.stateVersion);
  if (moved !== 1) throw changedMeanwhile();
}

export interface CreateTaskOptions {
  studioRoot: string;
  projectId: StudioId<"project">;
  /** Who does it. */
  by: "human";
  /** What the file of a task says; see `readTaskFile`. */
  task: unknown;
  /** Without it nothing is written. */
  apply?: boolean;
}

/** Writes down a new task as a draft, or says what it would be. */
export async function createTask({ studioRoot, projectId, by, task, apply = false }: CreateTaskOptions): Promise<TaskChange> {
  assertPerson(by);
  // Not the owner: a task is always of one project.
  if (!isId("project", projectId)) throw invalid([{ pointer: "/projectId", rule: "id.invalid" }], "ProjectId");
  const content = taskContent(task);
  await assertReader(studioRoot, projectId);
  const next: CurrentTask = { taskId: createId("task"), projectId, createdAt: new Date().toISOString(), state: "draft", stateVersion: 1, revision: 1, content, spent: NOTHING };
  const decide = (tasks: Tasks): TaskChange => {
    assertDependencies(tasks, content);
    return answer("changed", tasks, null, next);
  };
  // Nobody can name a new task yet, so it closes no circle.
  if (!apply) return await keptExecution.read(studioRoot, (handle) => decide(currentTasks(handle, projectId))) ?? decide(new Map());
  return keptExecution.change(studioRoot, (handle) => {
    const change = decide(currentTasks(handle, projectId));
    handle.run("INSERT INTO tasks (task_id, project_id, created_at, state, state_version) VALUES (?, ?, ?, ?, ?)", next.taskId, projectId, next.createdAt, next.state, next.stateVersion);
    writeRevision(handle, next);
    return { ...change, isWritten: true, taskId: next.taskId };
  });
}

export interface ChangeTaskOptions extends TaskRequest {
  by: "human";
  /** The revision that the person has seen. After another one the change is refused, so that nobody's words go unseen. */
  revision: number;
  apply?: boolean;
}

/** Decides on one task, and with `apply` writes what was decided in the same transaction. */
async function changeTask({ studioRoot, projectId, taskId, by, apply = false }: ChangeTaskOptions, decide: (task: CurrentTask, tasks: Tasks) => { change: TaskChange; next?: CurrentTask }): Promise<TaskChange> {
  assertPerson(by);
  await assertReader(studioRoot, projectId);
  if (!apply) {
    const found = await keptExecution.read(studioRoot, (handle) => {
      const { task, tasks } = taskFor(handle, taskId, projectId);
      return decide(task, tasks).change;
    });
    if (!found) throw hidden();
    return found;
  }
  // Looking for a task makes no database.
  if (await keptExecution.read(studioRoot, () => true) === null) throw hidden();
  return keptExecution.change(studioRoot, (handle) => {
    const { task, tasks } = taskFor(handle, taskId, projectId);
    const { change, next } = decide(task, tasks);
    if (!next) return change;
    if (next.revision > task.revision) writeRevision(handle, next);
    writeState(handle, task, next);
    return { ...change, isWritten: true };
  });
}

/** Writes the next revision of a task, or says what it would be: the whole content, not a part. What it said before stays readable. */
export async function reviseTask({ task: given, ...options }: ChangeTaskOptions & { task: unknown }): Promise<TaskChange> {
  const content = taskContent(given);
  return changeTask(options, (task, tasks) => {
    // The same request once more, too.
    if (isSame(content, task.content)) return { change: answer("unchanged", tasks, task, task) };
    if (task.revision !== options.revision) throw changedMeanwhile();
    const state = stateAfterRevision(task.state, task.content, content);
    assertDependencies(tasks, content, task.content);
    const next = { ...task, content, state, revision: task.revision + 1, stateVersion: task.stateVersion + 1 };
    const cycle = cycleOf(task.taskId, content.dependencies, tasks);
    if (cycle) return { change: answer("refused", tasks, task, task, { cycle: cycle.map((id) => ({ taskId: id, title: tasks.get(id)!.content.title })) }) };
    return { change: answer("changed", tasks, task, next, { isNewContract: !isSameContract(task.content, content) }), next };
  });
}

/** Moves a task by one step without changing what it says. */
const moveTask = (options: ChangeTaskOptions, step: "release" | "cancel", target: StoredState) => changeTask(options, (task, tasks) => {
  if (task.revision !== options.revision) throw changedMeanwhile();
  if (task.state === target) return { change: answer("unchanged", tasks, task, task) };
  const next = { ...task, state: stepFrom(task.state, step), stateVersion: task.stateVersion + 1 };
  if (step === "release" && lacksNow(task).length > 0) return { change: answer("refused", tasks, task, task) };
  return { change: answer("changed", tasks, task, next), next };
});

/**
 * Releases a draft, or a task whose last attempt failed and that may take more now: the person agrees that it is done as it stands, and that
 * the commands of its criteria run later without another question. If it still
 * waits for other tasks it is blocked, and ready as soon as those are accepted.
 */
export const releaseTask = (options: ChangeTaskOptions): Promise<TaskChange> => moveTask(options, "release", "ready");

/** Gives a task up. It stays readable, and nothing leads back from there. */
export const cancelTask = (options: ChangeTaskOptions): Promise<TaskChange> => moveTask(options, "cancel", "cancelled");

export interface TaskDeletion {
  /** `unchanged`: it was deleted before. */
  status: "changed" | "unchanged";
  isWritten: boolean;
  /** What goes, or null when it is gone. */
  task: { projectId: StudioId<"project">; title: string; revisions: number; dependents: Dependent[]; /** Work trees of its attempts, which stay until they are removed. */ trees: number; /** Sessions of its runs. Their files are the host's, hold what the agent was told, and stay. */ sessions: number } | null;
}

/**
 * Deletes a task with all its revisions for good, for the Studio's owner: it
 * does not come back from an older backup (M3-ADR-0039). Tasks that depend on
 * it go on naming it, and wait until a person revises them.
 */
export async function deleteTask({ studioRoot, taskId, by, revision, apply = false }: Omit<ChangeTaskOptions, "projectId">): Promise<TaskDeletion> {
  assertPerson(by);
  const found = await keptExecution.read(studioRoot, (handle, deleted) => {
    if (deleted.has(taskId)) return { task: null };
    const { task, tasks } = taskFor(handle, taskId, null);
    // Counts up, and none goes by itself. The log has a lock of its own, so a revision of this very moment goes, too.
    if (task.revision !== revision) throw changedMeanwhile();
    stepFrom(task.state, "delete");
    return { task: { projectId: task.projectId, title: task.content.title, revisions: task.revision, dependents: dependentsAfter(tasks, taskId, null), trees: handle.get<{ count: number }>("SELECT count(*) AS count FROM attempts JOIN workspaces USING (attempt_id) WHERE task_id = ? AND workspaces.state <> 'removed'", taskId)!.count, sessions: handle.get<{ count: number }>("SELECT count(*) AS count FROM runs JOIN attempts USING (attempt_id) WHERE task_id = ? AND session_id IS NOT NULL", taskId)!.count } };
  });
  if (!found) throw hidden();
  // The log comes first. From then on every other command does the rest, too, if this one is stopped.
  const isWritten = apply && await noteDeletion(studioRoot, taskId);
  if (apply) await keptExecution.erase(studioRoot);
  return { status: found.task === null || (apply && !isWritten) ? "unchanged" : "changed", isWritten, task: found.task };
}

export interface ListedTask {
  taskId: StudioId<"task">;
  projectId: StudioId<"project">;
  title: string;
  state: TaskState;
  stateVersion: number;
  revision: number;
  createdAt: string;
  lacks: Lack[];
  waitsFor: Wait[];
}
export const listed = (task: CurrentTask, tasks: Tasks): ListedTask => {
  const { taskId, projectId, content, stateVersion, revision, createdAt } = task;
  return { taskId, projectId, title: content.title, state: stateOf(task, tasks), stateVersion, revision, createdAt, lacks: lacksNow(task), waitsFor: waitsOf(task, tasks) };
};

/** The tasks of a project; with `null` those of all, each after what it depends on. */
export async function listTasks({ studioRoot, projectId }: Omit<TaskRequest, "taskId">): Promise<ListedTask[]> {
  await assertReader(studioRoot, projectId);
  return await keptExecution.read(studioRoot, (handle) => {
    const tasks = currentTasks(handle, projectId);
    return inOrder([...tasks.values()]).map((task) => listed(task, tasks));
  }) ?? [];
}

export interface TaskOrder {
  /** What could be started now, the first one first. */
  ready: ListedTask[];
  /** What has to happen before the others can: released and waiting, or not released yet, each after what it depends on. */
  later: ListedTask[];
}

/** What of a project could be started now, and what waits for what. */
export async function orderTasks({ studioRoot, projectId }: Omit<TaskRequest, "taskId">): Promise<TaskOrder> {
  await assertReader(studioRoot, projectId);
  return await keptExecution.read(studioRoot, (handle) => {
    const tasks = currentTasks(handle, projectId);
    const open = inOrder([...tasks.values()].filter(({ state }) => ["draft", "ready", "active", "review"].includes(state))).map((task) => listed(task, tasks));
    return { ready: open.filter(({ state }) => state === "ready"), later: open.filter(({ state }) => state === "blocked" || state === "draft") };
  }) ?? { ready: [], later: [] };
}

export interface TaskRevision {
  revision: number;
  recordedAt: string;
  author: "human";
  content: TaskContent;
}
export interface Task extends ListedTask {
  content: TaskContent;
  /** All of them, the oldest first. */
  revisions: TaskRevision[];
  /** The tasks that name this one. */
  dependents: Pick<ListedTask, "taskId" | "title" | "state">[];
}

/** One task with everything it ever said. */
export async function readTask({ studioRoot, projectId, taskId }: TaskRequest): Promise<Task> {
  await assertReader(studioRoot, projectId);
  const found = await keptExecution.read(studioRoot, (handle): Task => {
    const { task, tasks } = taskFor(handle, taskId, projectId);
    const contentOf = contentReader(handle.all<EdgeRow>("SELECT * FROM task_edges WHERE task_id = ? ORDER BY revision, ord", taskId));
    const rows = handle.all<RevisionRow>("SELECT task_id, revision, recorded_at, content FROM task_revisions WHERE task_id = ? ORDER BY revision", taskId);
    return {
      ...listed(task, tasks), content: task.content,
      revisions: rows.map((row) => ({ revision: row.revision, recordedAt: row.recorded_at, author: "human", content: contentOf(row) })),
      dependents: dependentsOf(taskId, tasks).map((other) => ({ taskId: other.taskId, title: other.content.title, state: stateOf(other, tasks) })),
    };
  });
  if (!found) throw hidden();
  return found;
}
