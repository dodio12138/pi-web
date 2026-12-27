// What a person does with a workflow (M4-ADR-0064 to 0066): starting one over
// tasks that they have released, seeing where it stands, letting it go on after
// they have done their part, pausing and cancelling it. The process that drives
// it is in workflow-driver.ts.
//
// It has no word of its own on a task: accepting, sending back, answering and
// merging are done where they always are.

import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalBytes } from "#protocol/canonical.ts";
import { parseDocument } from "#protocol/document.ts";
import { type PublicError, StudioError, invalid } from "#protocol/errors.ts";
import { type StudioId, createId, isId } from "#protocol/ids.ts";
import type { RunHost, RunModel } from "#protocol/run.ts";
import { digestOf } from "#protocol/sha256.ts";
import { type WorkflowDocument, inStepOrder } from "#protocol/workflow.ts";
import { assertReader, hidden } from "#registry/projects.ts";
import { type Amounts, roomOf, shareOf } from "#execution/attempt-rules.ts";
import { attemptRecords, now } from "#execution/attempt-records.ts";
import { type Attempt, type Claim, attemptOf, claimTask, observe } from "#execution/attempts.ts";
import { type ReadHandle, keptExecution } from "#execution/database.ts";
import { isAlive } from "#execution/processes.ts";
import { startAlone } from "#execution/programs.ts";
import { type StopOptions, stopAttempt } from "#execution/runs.ts";
import type { StepOptions } from "#execution/steps.ts";
import { type TaskContent, withoutWords } from "#execution/task-content.ts";
import { type CurrentTask, inOrder, lacksNow, stepFrom } from "#execution/task-rules.ts";
import { type ListedTask, assertPerson, listed, writeState } from "#execution/tasks.ts";
import { type WorkflowRecord, isSilent, lookerIn, startedAttempts, workflowChanged, workflowFor, workflowRecords } from "#execution/workflow-records.ts";
import { type AgreedTask, type StepStanding, type StepWhy, type WorkflowContent, type WorkflowState, isGoingOn, isOver, mostOf, placeOf, usualSteps } from "#execution/workflow-rules.ts";

export interface WorkflowRequest {
  studioRoot: string;
  /** For whom, as for a task. `null` is the owner of the Studio. */
  projectId: StudioId<"project"> | null;
  workflowId: StudioId<"workflow">;
}

export interface Workflow extends Pick<WorkflowRecord, "workflowId" | "projectId" | "startedAt" | "pausedAt" | "cancelRequestedAt" | "cancelledAt"> {
  state: WorkflowState;
  steps: StepStanding[];
  /** What was agreed to, with the title of today. That is null when it was deleted. */
  tasks: (AgreedTask & { title: string | null })[];
  model: string;
  retries: number;
  /** The process that drives it, as far as it is written down. `isSilent`: for so long that it may be gone. Only `readWorkflow` looks whether it is there. */
  driver: { heardAt: string; isSilent: boolean } | null;
}
export type Looker = ReturnType<typeof lookerIn>;
export function workflowIn(looker: Looker, record: WorkflowRecord): Workflow {
  const { workflowId, projectId, startedAt, pausedAt, cancelRequestedAt, cancelledAt, content: { tasks, model, retries }, driver, heardAt } = record;
  const titles = looker.tasksOf(projectId);
  return {
    workflowId, projectId, startedAt, pausedAt, cancelRequestedAt, cancelledAt, ...looker.lookAt(record), model, retries, driver: driver && { heardAt: heardAt!, isSilent: isSilent(record) },
    tasks: tasks.map((task) => ({ ...task, title: titles.get(task.taskId)?.content.title ?? null })),
  };
}

/** All workflows of a project, or with `null` of all, where each stands and what waits for the person. No process and no Git, so it can be asked for again and again. */
export async function listWorkflows({ studioRoot, projectId }: Omit<WorkflowRequest, "workflowId">): Promise<Workflow[]> {
  await assertReader(studioRoot, projectId);
  const started = await startedAttempts(studioRoot);
  return await keptExecution.read(studioRoot, (handle) => {
    const looker = lookerIn(handle, started);
    return workflowRecords(handle, projectId).map((record) => workflowIn(looker, record));
  }) ?? [];
}

async function readOne({ studioRoot, projectId, workflowId }: WorkflowRequest): Promise<{ record: WorkflowRecord; workflow: Workflow }> {
  const started = await startedAttempts(studioRoot);
  const found = await keptExecution.read(studioRoot, (handle) => {
    const record = workflowFor(handle, workflowId, projectId);
    return { record, workflow: workflowIn(lookerIn(handle, started), record) };
  });
  if (!found) throw hidden();
  return found;
}
/** One of them, after a look whether the process that drives it is still there. */
export async function readWorkflow(request: WorkflowRequest): Promise<Workflow> {
  await assertReader(request.studioRoot, request.projectId);
  const { record, workflow } = await readOne(request);
  if (!record.driver || await isAlive(record.driver) !== false) return workflow;
  // It was ended without a word. Nothing else is wrong with that, and the next one takes over.
  const { steps } = workflow;
  return { ...workflow, driver: null, state: workflow.state === "running" ? steps.some(({ state }) => ["eligible", "running"].includes(state)) ? "idle" : steps.some(({ state }) => state === "needsLook") ? "needsLook" : "waiting" : workflow.state };
}

/**
 * - `nothing`: no task of the project is released.  - `notReleased`, `room`, `elsewhere`: see `others`: these tasks are not released, have used up their limits, or are in another workflow that is not over.
 * - `model`, `credentials`: as for a run.
 */
export type NoWorkflow = "nothing" | "notReleased" | "room" | "elsewhere" | "model" | "credentials";
export interface StartWorkflowOptions extends StepOptions {
  projectId: StudioId<"project">;
  by: "human";
  /** From `readWorkflowFile`. Without it: work on each task, check it, show it to the person. */
  definition?: unknown;
  /** Which tasks. With a definition, one for each of its names; without either, all that are released. */
  tasks?: readonly { name?: string; taskId: string }[];
  host: RunHost;
  model: string;
  /** How often to try again by itself, for each task, after a fault of the model or its server. */
  retries?: number;
  /** Also releases those of the tasks that are not yet: whoever agrees to the start agrees to that. */
  release?: boolean;
  /** The script that drives it. */
  driver: string;
  /** Of the preview that the person has seen. Needed with `apply`. */
  digest?: string;
  apply?: boolean;
}
export const MAX_RETRIES = 5;
export interface WorkflowStart {
  status: "planned" | "started" | "refused";
  isWritten: boolean;
  why: NoWorkflow | null;
  /** Of all that a person agrees to. */
  digest: string | null;
  content: WorkflowContent | null;
  /** What the tasks say, in the order in which they are begun. */
  tasks: { name: string; task: ListedTask; content: TaskContent; most: Amounts }[];
  others: { taskId: StudioId<"task">; workflowId: StudioId<"workflow"> | null }[];
  model: RunModel | null;
  /** What the first attempt would start from now, or what is in its way. */
  first: Claim | null;
  /** Others that could begin as well, but build on accepted work that is not merged. Only in a preview. */
  unmerged: Claim[];
  workflow: Workflow | null;
  driving: Driving | null;
}
export interface Driving {
  /** `unknown`: it was started, and has not said that it drives. `failed`: it does not; the workflow is there all the same. */
  status: "driving" | "failed" | "unknown";
  error?: PublicError;
}
const START_MS = 60_000;

/** Starts the process that drives a workflow. It goes on when this one, its terminal or Pi Web ends. */
async function startDriver(studioRoot: string, workflowId: string, script: string): Promise<Driving> {
  const line = await startAlone(process.execPath, ["--no-warnings", "--experimental-strip-types", script, JSON.stringify({ studioRoot: resolve(studioRoot), workflowId })], { cwd: "/", env: process.env, timeoutMs: START_MS });
  if (line === null) return { status: "unknown" };
  const { status, error } = JSON.parse(line) as { status?: string; error?: PublicError };
  // Another one drives it: that is what was wanted.
  return status === "driving" || status === "driven" ? { status: "driving" } : { status: "failed", ...(error ? { error } : {}) };
}

interface Plan { why: NoWorkflow | null; content: WorkflowContent | null; chosen: { name: string; task: CurrentTask; most: Amounts }[]; others: WorkflowStart["others"]; released: CurrentTask[] }
/** What a start would be. Asked once to show it, and again in the transaction that writes it. */
function planIn(handle: ReadHandle, looker: Looker, { projectId, model, retries, release, given, definition }: { projectId: StudioId<"project">; model: string; retries: number; release: boolean; given: StartWorkflowOptions["tasks"]; definition: WorkflowDocument | null }): Plan {
  const no = (why: NoWorkflow, others: WorkflowStart["others"] = []): Plan => ({ why, content: null, chosen: [], others, released: [] });
  const tasks = looker.tasksOf(projectId);
  const canRelease = (task: CurrentTask) => release && ["draft", "failed"].includes(task.state) && lacksNow(task).length === 0;
  const wanted = given ? given.map(({ taskId }) => { const task = tasks.get(taskId); if (!task) throw hidden(); return canRelease(task) ? { ...task, state: stepFrom(task.state, "release") } : task; }) : [...tasks.values()].filter(({ state }) => state === "ready");
  if (wanted.length === 0) return no("nothing");
  const taken = new Map(workflowRecords(handle, projectId).flatMap((record) => {
    const { state, steps } = looker.lookAt(record);
    // What is done there, or never goes on there because it was revised or something before it was, is free, whatever becomes of the others.
    return isOver(state) ? [] : steps.filter(isGoingOn).map(({ taskId }) => [taskId as string, record.workflowId] as const);
  }));
  const about = (some: CurrentTask[]) => some.map(({ taskId }) => ({ taskId, workflowId: taken.get(taskId) ?? null }));
  const elsewhere = wanted.filter(({ taskId }) => taken.has(taskId));
  if (elsewhere.length > 0) return no("elsewhere", about(elsewhere));
  const notReleased = wanted.filter(({ state }) => state !== "ready" && state !== "review");
  if (notReleased.length > 0) return no("notReleased", about(notReleased));
  const full = wanted.filter(({ state, content: { limits }, spent }) => state === "ready" && !(limits && shareOf(roomOf(limits, spent))));
  if (full.length > 0) return no("room", about(full));

  const nameOf = new Map(inOrder(wanted).map(({ taskId }, index) => [taskId as string, given?.find((one) => one.taskId === taskId)?.name ?? `task-${index + 1}`]));
  const hasChecks = ({ content: { criteria } }: CurrentTask) => criteria.some(({ kind }) => kind !== "manual");
  const steps = definition ?? usualSteps(inOrder(wanted).map((task) => ({ name: nameOf.get(task.taskId)!, hasChecks: hasChecks(task), dependsOn: [...new Set(task.content.dependencies.flatMap(({ taskId }) => nameOf.get(taskId) ?? []))] })));
  const idle = steps.steps.findIndex((step) => step.kind === "verification" && !hasChecks(wanted.find(({ taskId }) => nameOf.get(taskId) === step.task)!));
  if (idle >= 0) throw invalid([{ pointer: `/steps/${idle}`, rule: "step.nothingToCheck" }], "Workflow");
  // A file may order the tasks against what they themselves wait for. Then nothing could ever begin, and nobody could help it.
  const reviewOf = new Map(steps.steps.flatMap(({ stepId, kind, task }) => (kind === "humanReview" ? [[task, stepId] as const] : [])));
  const before = new Map(wanted.filter(({ state }) => state === "ready").map(({ taskId, content: { dependencies } }) => [nameOf.get(taskId)!, dependencies.flatMap((one) => reviewOf.get(nameOf.get(one.taskId) ?? "") ?? [])]));
  if (!inStepOrder(steps.steps.map((step) => (step.kind === "agentTask" ? { ...step, dependsOn: [...step.dependsOn ?? [], ...before.get(step.task) ?? []] } : step)))) throw invalid([{ pointer: "/steps", rule: "step.againstDependencies" }], "Workflow");
  const chosen = inOrder(wanted).map((task) => {
    // Work that waits for its review is taken on as it is, and by itself there is no other attempt at it.
    const isWorked = task.state === "review";
    const numbers = attemptRecords(handle, null, "task_id = ?", task.taskId).filter(({ attempt }) => !isWorked || attempt!.startedAt !== null).map(({ attempt }) => attempt!.number);
    const last = Math.max(0, ...numbers);
    return { name: nameOf.get(task.taskId)!, task, after: isWorked ? last - 1 : last, most: mostOf(task.content.limits!, task.spent, isWorked ? 0 : 1 + retries) };
  });
  const content: WorkflowContent = { schemaVersion: 1, definition: steps, tasks: chosen.map(({ name, task: { taskId, revision }, after, most }) => ({ name, taskId, revision, after, most })), model, retries };
  return { why: null, content, chosen, others: [], released: wanted.flatMap(({ taskId, state }) => { const before = tasks.get(taskId)!; return before.state === state ? [] : [before]; }) };
}

/** The definition and the tasks as they were given, once they fit each other. */
function givenOf({ definition, tasks }: Pick<StartWorkflowOptions, "definition" | "tasks">): { definition: WorkflowDocument | null; given: StartWorkflowOptions["tasks"] } {
  const issue = (pointer: string, rule: string) => invalid([{ pointer, rule }], "Workflow");
  if (tasks && (tasks.length === 0 || new Set(tasks.map(({ taskId }) => taskId)).size !== tasks.length)) throw issue("/tasks", "tasks.duplicate");
  if (definition === undefined) {
    if (tasks?.some(({ name }) => name !== undefined)) throw issue("/tasks", "tasks.namesWithoutSteps");
    return { definition: null, given: tasks };
  }
  let checked: WorkflowDocument;
  try {
    checked = parseDocument("Workflow", definition);
  } catch (error) {
    throw withoutWords(error, "Workflow");
  }
  const names = [...new Set(checked.steps.map(({ task }) => task))].sort();
  if (JSON.stringify(names) !== JSON.stringify((tasks ?? []).map(({ name }) => name ?? "").sort())) throw issue("/tasks", "tasks.namesDoNotFit");
  return { definition: checked, given: tasks };
}

/**
 * Starts a workflow, or says what that would be: every task at its revision, the
 * model, and the most that it can use. With `apply` it is written down with its
 * own copy of all that, and a process of its own begins to drive it.
 */
export async function startWorkflow({ projectId, by, host, model: name, retries = 0, release = false, driver, digest: seen, apply = false, ...options }: StartWorkflowOptions): Promise<WorkflowStart> {
  const { studioRoot, store } = options;
  assertPerson(by);
  if (!isId("project", projectId)) throw invalid([{ pointer: "/projectId", rule: "id.invalid" }], "ProjectId");
  if (!Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES || (apply && seen === undefined)) throw invalid([{ pointer: apply && seen === undefined ? "/digest" : "/retries", rule: "workflow.invalid" }], "Workflow");
  const given = givenOf(options);
  await assertReader(studioRoot, projectId);
  const nothing: WorkflowStart = { status: "refused", isWritten: false, why: "nothing", digest: null, content: null, tasks: [], others: [], model: null, first: null, unmerged: [], workflow: null, driving: null };
  const model = await host.describe(name);
  if (!model || model.credentials === null) return { ...nothing, model, why: model ? "credentials" : "model" };

  const started = await startedAttempts(studioRoot);
  const workflowId = createId("workflow");
  const record = (content: WorkflowContent): WorkflowRecord => ({ workflowId, projectId, startedAt: now(), content, digest: digestOf(canonicalBytes({ projectId, ...content })), pausedAt: null, cancelRequestedAt: null, cancelledAt: null, driver: null, heardAt: null });
  const look = (handle: ReadHandle) => {
    const looker = lookerIn(handle, started);
    const plan = planIn(handle, looker, { projectId, model: name, retries, release, ...given });
    if (!plan.content) return { answer: { ...nothing, model, why: plan.why, others: plan.others }, next: null, begin: [], released: [] };
    // From here on as they will be then.
    for (const task of plan.released) (looker.tasksOf(projectId) as Map<string, CurrentTask>).set(task.taskId, { ...task, state: "ready" });
    const next = record(plan.content);
    const begin = looker.lookAt(next).steps.flatMap(({ action, taskId }) => (action?.kind === "claim" ? [taskId] : []));
    const tasks = plan.chosen.map(({ name: own, task, most }) => ({ name: own, task: listed(task, looker.tasksOf(projectId)), content: task.content, most }));
    return { answer: { ...nothing, status: "planned" as const, why: null, digest: next.digest, content: next.content, tasks, model }, next, begin, released: plan.released };
  };
  const plan = await keptExecution.read(studioRoot, look);
  if (!plan) return { ...nothing, model };
  if (!plan.next) return plan.answer;
  if (!apply) {
    const { tasks: agreed } = plan.next.content;
    const claim = (id: string) => { const { taskId, revision } = agreed.find((one) => one.taskId === id)!; return claimTask({ studioRoot, store, projectId, taskId, revision, asReleased: release, by }); };
    const [begin, ...others] = plan.begin;
    const first = begin === undefined ? null : await claim(begin);
    const unmerged: Claim[] = [];
    // Only these can have it in their way, and each look asks Git.
    for (const id of others) if (plan.answer.tasks.find(({ task }) => task.taskId === id)!.content.dependencies.length > 0) unmerged.push(await claim(id));
    return { ...plan.answer, first, unmerged: unmerged.filter(({ why }) => why === "unmerged") };
  }
  const written = await keptExecution.change(studioRoot, (handle) => {
    const { answer, next, released } = look(handle);
    if (!next) return answer;
    if (next.digest !== seen) throw workflowChanged();
    for (const task of released) writeState(handle, task, { ...task, state: stepFrom(task.state, "release"), stateVersion: task.stateVersion + 1 });
    handle.run("INSERT INTO workflows (workflow_id, project_id, started_at, content, digest) VALUES (?, ?, ?, ?, ?)", workflowId, projectId, next.startedAt, JSON.stringify(next.content), next.digest);
    return { ...answer, status: "started" as const, isWritten: true };
  });
  if (!written.isWritten) return written;
  const driving = await startDriver(studioRoot, workflowId, driver);
  return { ...written, driving, workflow: (await readOne({ studioRoot, projectId, workflowId })).workflow };
}

interface ChangeOptions extends WorkflowRequest { by: "human"; apply?: boolean }
export interface ContinueOptions extends ChangeOptions {
  /** Tasks of it at which the person wants one more attempt, after they sent the work back, or an end after which nothing is tried again by itself. Each costs up to `share`. `after`: the last attempt that the person has seen; with another one by now it is refused. */
  again?: readonly (string | { taskId: string; after: string | null })[];
  driver: string;
}
export interface Continuing {
  /** `over`: nothing is left to do.  `cancelling`: a person has cancelled it; that has to be brought to its end.  `nothing`: all that is left waits for the person, so no process is started. */
  status: "changed" | "over" | "cancelling" | "nothing";
  isWritten: boolean;
  workflow: Workflow;
  /** What would go on now, or be tried again. */
  next: StepStanding[];
  again: { taskId: StudioId<"task">; share: Amounts | null }[];
  driving: Driving | null;
}
/** Where a person can ask for one more attempt. */
const AGAIN: readonly (StepWhy | null)[] = ["sentBack", "ended", "notMade", "interrupted", "olderDatabase"];

/** Lets a workflow go on after a person has done their part, a pause, or a stop of any kind. What was tried in vain is tried again, and nothing whose outcome is not known. */
export async function continueWorkflow({ by, again = [], driver, apply = false, ...request }: ContinueOptions): Promise<Continuing> {
  assertPerson(by);
  const { studioRoot, projectId, workflowId } = request;
  await assertReader(studioRoot, projectId);
  const started = await startedAttempts(studioRoot);
  const look = (handle: ReadHandle): { found: Continuing; places: string[] } => {
    const looker = lookerIn(handle, started);
    const record = workflowFor(handle, workflowId, projectId);
    const workflow = workflowIn(looker, record);
    const { steps } = looker.lookAt(record, { withoutHalts: true });
    const chosen = again.map((one) => {
      const { taskId, after } = typeof one === "string" ? { taskId: one, after: undefined } : one;
      const step = steps.find((other) => other.taskId === taskId && other.kind === "agentTask");
      if (!step) throw hidden();
      if (after !== undefined && after !== step.attemptId) throw workflowChanged();
      const isGiven = step.action?.kind === "claim" && step.action.as === "again";
      if (!isGiven && !AGAIN.includes(step.why)) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "workflow.notAgain" }] }, { message: "Another attempt at this task cannot be asked for as it stands now. See: studio workflow show" });
      const { content: { limits }, spent } = looker.tasksOf(record.projectId).get(taskId)!;
      return { step, taskId: step.taskId, share: limits ? shareOf(roomOf(limits, spent)) : null, place: placeOf(looker.factsFor(record, taskId)) };
    });
    const next = steps.filter((step) => ["eligible", "running"].includes(step.state) || chosen.some((one) => one.step === step));
    const status = isOver(workflow.state) ? "over" : workflow.state === "cancelling" ? "cancelling" : next.length === 0 ? "nothing" : "changed";
    return { found: { status, isWritten: false, workflow, next, again: chosen.map(({ taskId, share }) => ({ taskId, share })), driving: null }, places: chosen.map(({ place }) => place) };
  };
  const first = await keptExecution.read(studioRoot, look);
  if (!first) throw hidden();
  if (!apply || ["over", "cancelling"].includes(first.found.status)) return first.found;
  const done = await keptExecution.change(studioRoot, (handle) => {
    const { found, places } = look(handle);
    if (["over", "cancelling"].includes(found.status)) return found;
    for (const [index, { taskId }] of found.again.entries()) handle.run("INSERT INTO workflow_permits (workflow_id, task_id, place, given_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", workflowId, taskId, places[index], now());
    handle.run("UPDATE workflows SET paused_at = NULL WHERE workflow_id = ?", workflowId);
    handle.run("DELETE FROM workflow_halts WHERE workflow_id = ?", workflowId);
    return { ...found, isWritten: true };
  });
  const driving = done.status === "changed" && done.isWritten ? await startDriver(studioRoot, workflowId, driver) : null;
  return { ...done, driving, workflow: (await readOne(request)).workflow };
}

/** Nothing new begins any more. What runs goes on to its end, and nothing that is there is touched. */
export async function pauseWorkflow({ by, apply = false, ...request }: ChangeOptions): Promise<{ status: "changed" | "unchanged"; isWritten: boolean; workflow: Workflow }> {
  assertPerson(by);
  const { studioRoot, projectId, workflowId } = request;
  await assertReader(studioRoot, projectId);
  const { workflow } = await readOne(request);
  if (workflow.pausedAt !== null || workflow.state === "cancelling" || isOver(workflow.state)) return { status: "unchanged", isWritten: false, workflow };
  if (!apply) return { status: "changed", isWritten: false, workflow };
  await keptExecution.change(studioRoot, (handle) => {
    workflowFor(handle, workflowId, projectId);
    handle.run("UPDATE workflows SET paused_at = ? WHERE workflow_id = ? AND paused_at IS NULL", now(), workflowId);
  });
  return { status: "changed", isWritten: true, workflow: (await readOne(request)).workflow };
}

export interface CancelOptions extends ChangeOptions, StepOptions, Pick<StopOptions, "waitMs" | "graceMs"> {
  /** How long its driver may take to end what it is just at. */
  driverMs?: number;
}
export interface Cancelling {
  /** `cancelled`: it is known that nothing of it is running. `unchanged`: it was over before. `unconfirmed`: nothing new begins, but see `open` and `isDriven`; do the same again. */
  status: "cancelled" | "unchanged" | "unconfirmed";
  isWritten: boolean;
  workflow: Workflow;
  /** Attempts of it of which something may still run, or in a preview, that would be stopped. */
  open: Attempt[];
  /** Its driver is still there, or nobody can say. */
  isDriven: boolean;
}
const LOOK_MS = 500;

/** Cancels a workflow, from the top down: nothing new begins, its driver ends, and then its attempts are stopped. Results, receipts and work trees stay, and so do the tasks. */
export async function cancelWorkflow({ by, apply = false, driverMs = 90_000, waitMs, graceMs, store, ...request }: CancelOptions): Promise<Cancelling> {
  assertPerson(by);
  const { studioRoot, projectId, workflowId } = request;
  await assertReader(studioRoot, projectId);
  const { workflow } = await readOne(request);
  if (isOver(workflow.state)) return { status: "unchanged", isWritten: false, workflow, open: [], isDriven: false };
  if (!apply) return { status: "cancelled", isWritten: false, workflow, open: await atWork(request), isDriven: workflow.driver !== null };
  await keptExecution.change(studioRoot, (handle) => handle.run("UPDATE workflows SET cancel_requested_at = coalesce(cancel_requested_at, ?) WHERE workflow_id = ?", now(), workflowId));
  const until = performance.now() + driverMs;
  for (;;) {
    const { record } = await readOne(request);
    if (!record.driver || await isAlive(record.driver) === false) break;
    if (performance.now() > until) return { status: "unconfirmed", isWritten: true, workflow: (await readOne(request)).workflow, open: await atWork(request), isDriven: true };
    await delay(LOOK_MS);
  }
  const open: Attempt[] = [];
  for (const { attemptId } of await atWork(request)) {
    const { status, attempt } = await stopAttempt({ studioRoot, store, projectId, attemptId, by, apply: true, waitMs, graceMs });
    if (status === "unconfirmed") open.push(attempt);
  }
  if (open.length === 0) await keptExecution.change(studioRoot, (handle) => handle.run("UPDATE workflows SET cancelled_at = coalesce(cancelled_at, ?), driver = NULL, heard_at = NULL WHERE workflow_id = ?", now(), workflowId));
  return { status: open.length > 0 ? "unconfirmed" : "cancelled", isWritten: true, workflow: (await readOne(request)).workflow, open, isDriven: false };
}
/** The attempts that were claimed for the workflow and still hold their place, and those whose checks it began and nobody ends any more. What a person has at work there themselves is not among them. */
async function atWork({ studioRoot, projectId, workflowId }: WorkflowRequest): Promise<Attempt[]> {
  const records = await keptExecution.read(studioRoot, (handle) => {
    const { content } = workflowFor(handle, workflowId, projectId);
    const own = new Set(handle.all<{ attempt_id: string }>("SELECT attempt_id FROM workflow_attempts WHERE workflow_id = ?", workflowId).map(({ attempt_id: id }) => id));
    return content.tasks.flatMap(({ taskId, after }) => attemptRecords(handle, null, "task_id = ?", taskId).filter(({ attempt, lease, place }) => attempt!.number > after && lease !== null && (lease.work === "check" || own.has(place.attemptId))));
  }) ?? [];
  const found = await observe(records);
  return found.filter(({ record: { lease }, processes }) => lease!.work === "run" || !processes.some(({ pid, isCertain }) => isCertain && pid === lease!.process?.pid)).map(attemptOf);
}
