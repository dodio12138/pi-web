// Studio's tasks, what goes from a project into the library (M5-ADR-0070), and backups (M6-ADR-0077), in
// a process of its own beside the server (fork only, M4-ADR-0068). lib/studio-tasks.ts starts it and talks to it over Node's
// channel: { id, request } comes in, or { cancel: id } for one that nobody waits
// for any more, and { id, code, text } goes out, where 0 is an answer and 3 Studio's public error. It ends when the channel does.
//
// It runs as it stands while developing, by Node's own type stripping, and as
// .next/server/studio-tasks.js in a build. So it imports relative files with
// their extension, and nothing of Next.js or Pi Web.

import { mkdir, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
// @ts-expect-error TS5097: Node needs the extension.
import { StudioError, toStudioError, type StudioId } from "../packages/studio-core/src/index.ts";
import {
  isObjectName,
  acceptResult, answerApproval, cancelTask, cancelWorkflow, checkResult, continueWorkflow, createTask, doOnce, draftTaskSet, isFromSet, judgeCriterion, listTasks, listWorkflows, pauseWorkflow, previewMerge, readChanges, readOverview, readOverviews, readReview, readTask, readWorkflow, reviseTask,
  sendBack, shownText, startWorkflow, textOf, upgradeTasks,
  type Amounts, type Answer, type ChangeMark, type Claim, type CriterionStanding, type Driving, type Lack, type Mark, type MergePreview, type NoWorkflow, type NotAcceptable, type Overview, type RunOutcome, type ShownChange, type StepWhy, type TaskContent, type TaskStanding, type Wait,
// @ts-expect-error TS5097: Node needs the extension.
} from "../packages/studio-core/src/execution/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { openDiskStore } from "../packages/studio-core/src/registry/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { type BackupRequest, backupWork, isBackupRequest } from "./studio-backup.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { logOf } from "./studio-child-log.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { commandFor } from "./studio-commands.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { type DoctorRequest, doctorWork, isDoctorRequest } from "./studio-doctor.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { type KeepRequest, isKeepRequest, keepWork } from "./studio-keep.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { seen, seenName } from "./studio-seen.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { type Moment, isFlowOver, isMoving, isWaiting, momentsOf, waitingMark } from "./studio-task-moments.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { type SetRequest, commandsOf, isSetRequest, releaseOf, seenContent, setWork } from "./studio-workflow.ts";

// What the page asks for

/** A task as the person has seen it. */
export interface SeenTask { task: string; revision: number }
export type TaskQuery =
  | { action: "list" }
  | { action: "task"; task: string }
  /** `path`: only this file, and more of it. */
  | { action: "changes"; attempt: string; path?: string }
  /** What a check printed. */
  | { action: "output"; attempt: string; criterion: string }
  | { action: "merge"; attempt: string }
  /** What a start would be. */
  | { action: "plan"; tasks: SeenTask[]; model: string }
  | { action: "upgrade"; apply: boolean };
/** Where a passage begins: the chat, and the message in it if that had an ID already. */
export interface Passage { session: string; entry: string | null }
/** Each says what the person has seen, and has an ID (`request`) by which it is done once. */
export type TaskOrder = { request: string } & (
  /** `revision` is null for a new one, whose ID the page has made up. */
  | { action: "write"; task: string; revision: number | null; content: Partial<TaskContent>; /** The passage that a new one was written from, by Pi's IDs. */ origin?: Passage }
  /** Several are begun one after the other. */
  | { action: "start"; tasks: SeenTask[]; model: string; digest: string }
  /** Drafts of what a workflow of the library holds. */
  | { action: "use"; resource: string; version: string }
  | { action: "answer"; question: string; digest: string; answer: Answer; note?: string }
  | { action: "judge"; attempt: string; digest: string; criterion: string; isPassed: boolean; note?: string }
  | { action: "check"; attempt: string; digest: string; revision: number; criterion: string }
  /** Only a check that the person has had run by itself. What a workflow runs ends with the workflow. */
  | { action: "stopCheck"; attempt: string }
  | { action: "accept"; attempt: string; digest: string; revision: number }
  | { action: "sendBack"; attempt: string; digest?: string; revision: number; note: string; goesOn: boolean }
  /** `again`: one more attempt at this task, after the one that the person has seen. */
  | { action: "goOn"; workflow: string; again?: { task: string; after: string | null } }
  | { action: "pause" | "cancel"; workflow: string }
  | { action: "giveUp"; task: string; revision: number }
);
export type TaskRequest = (TaskQuery | TaskOrder) & { studioRoot: string; projectId: StudioId<"project">; /** The project's folder. */ root: string; /** For `task`: where the command line of Studio is. */ home?: string };

/** How many things wait in each project of the Studio. Only the person's own page may ask. */
export interface CountRequest { counts: true; studioRoot: string }

// What it gets. No path of this machine is in any of it, but for what the person or the agent wrote, and `TaskDetail.command`.

/** Text whose every character can be told (`shownText`). */
export interface Shown { lines: string[]; unusual: number }
export interface TaskRow {
  id: string;
  title: string;
  revision: number;
  moment: Moment;
  why: StepWhy | null;
  waits: boolean;
  lacks: Lack[];
  waitsFor: { id: string; title: string | null; reason: Wait["reason"] }[];
  /** All that there were, by their IDs. The folder of a run is named after its attempt. */
  attempts: string[];
  /** The last attempt. `since`: when it began. `end`: how it ended. */
  attempt: null | { id: string; number: number; since: string | null; end: { outcome: RunOutcome | null; reason: string | null } | null; use: { minutes: number; ofMinutes: number; tokens: number; ofTokens: number; /** Requests of which nobody knows what they used. */ unknown: number }; /** At work: what it did last, or the command that is running, and since when it waits for the model. */ step: { tool: string; what: string | null; at: string } | null; askedAt: string | null };
  /** The person has had a check run once more, by itself, and its end is not known yet. */
  isChecked: boolean;
  /** What one more attempt may use. */
  next: Amounts | null;
  /** The one that is not over. `tasks`: how many it has. `left`: at how many of them something can still come. */
  workflow: null | { id: string; model: string; tasks: number; left: number; isPaused: boolean; /** What the person has to merge first. */ merge: string[] };
  result: null | { changes: number; standings: { criterionId: string; kind: CriterionStanding["criterion"]["kind"]; state: CriterionStanding["state"] }[]; obstacles: NotAcceptable[] };
}
export interface TaskQuestion {
  id: string;
  task: string;
  digest: string;
  /** Which command of its run it is. */
  number: number;
  askedAt: string;
  text: Shown;
  /** Below the project. Empty for the project itself. */
  directory: Shown;
  seconds: number;
  marks: Mark[];
  /** Whether it can be allowed for the rest of the run. */
  mayRepeat: boolean;
}
export interface TasksView { /** Whose tasks these are. */ project: string; rows: TaskRow[]; questions: TaskQuestion[]; /** How many tasks wait for the person. */ waits: number; isMoving: boolean }

export interface ProjectCount {
  id: string;
  /** Each thing that waits for the person, by `waitingMark()`. Null when what is known of the tasks is damaged. */
  waiting: string[] | null;
  /** The one that waits, when it is just one. */
  only: TaskRow | null;
  /** Of what waits, where Pi has stopped to ask. */
  asking: number;
  atWork: number;
}

export interface TaskFile extends Pick<ShownChange, "kind" | "added" | "removed" | "patch" | "missing"> {
  path: string;
  /** The same with every character to be seen. */
  name: string;
  marks: ChangeMark[];
  /** Both kinds, when they are not the same: what can be run, a link. */
  modes: [string, string] | null;
}
export interface TaskCheck {
  id: string;
  kind: CriterionStanding["criterion"]["kind"];
  description: string;
  /** What it runs. The description is what somebody has said of it. */
  command: Shown | null;
  state: CriterionStanding["state"];
  endedAt: string | null;
  exitCode: number | null;
  /** Why it has no exit code, or none that counts. */
  end: string | null;
  seconds: number | null;
  note: string | null;
  hasOutput: boolean;
  /** Files of the result that were changed while it ran. */
  altered: string[];
  failedBefore: number;
  isOutdated: boolean;
}
export interface TaskDetail {
  id: string;
  title: string;
  revision: number;
  state: TaskStanding["task"]["state"];
  /** As it was written, for changing it. */
  content: TaskContent;
  /** The same for reading, with every character to be seen, and without its commands. */
  words: TaskContent;
  /** The commands of its checks as a person has to see them. */
  commands: TaskCommand[];
  review: null | {
    attempt: string;
    /** Null when there is no result. */
    digest: string | null;
    /** The short name of its commit. */
    commit: string | null;
    checks: TaskCheck[];
    hasRoom: boolean;
  };
  /** What the person said when they last sent the work back. */
  lastNote: string | null;
  /** The process that drives it has ended without a word, which the view cannot know. */
  isGone: boolean;
  /** What leads on where it is stuck and the page has no button for that, to be pasted. */
  command: string | null;
  origin: Passage | null;
  /** The workflow of the library that it was made from, as it was called then. */
  source: null | { resource: string; version: string; name: string };
  /** The chat of each attempt that got as far as one. */
  chats: { attempt: string; number: number; session: string }[];
  /** Of all these chats those that Pi Web does not have any more. Said by the server: no path comes here. */
  gone?: string[];
}
export interface TaskCommand { id: string; text: Shown; directory: Shown; seconds: number; marks: Mark[] }
export interface PlannedTask {
  id: string;
  title: string;
  /** What comes before it, of those that are begun with it. */
  after: string[];
  most: Amounts;
  commands: TaskCommand[];
}
export interface TaskPlan {
  why: NoWorkflow | null;
  digest: string | null;
  model: { name: string; provider: string; id: string; isPriced: boolean } | null;
  /** All of them together. */
  most: Amounts | null;
  /** In the order in which they are begun. Empty when they cannot be. */
  tasks: PlannedTask[];
  /** With `why`: the tasks that it is about, if any. */
  about: string[];
  /** Tasks that build on accepted work which is not merged, each with what merges it. */
  merge: { task: string; lines: string[] }[];
  /** Where it would begin. `why`: what keeps it from that now. */
  first: null | { why: Claim["why"]; commit: string | null; branch: string | null; /** Not committed, so not in it. */ missing: string[]; ignored: string[] };
}
export interface TaskMerge extends Pick<MergePreview, "status" | "conflicts" | "isResultTree" | "inTheWay" | "hasDrivers"> { command: string | null; branch: string | null }
export type TaskDone = { /** It was done before, or somebody is at it: see `view`. */ isRepeated: boolean; view: TasksView; revision?: number; /** The drafts that were made, in their order. */ made?: string[]; driving?: Driving["status"]; status?: string };
export interface TaskUpgrade { status: "changed" | "unchanged"; from: number; to: number; backup: string | null }

/** For a person to paste, so only with what Git itself would call a commit. */
const mergeOf = (commit: string): string[] => (isObjectName(commit) ? [`git merge --no-ff ${commit}`] : []);
const hidden = () => new StudioError("NOT_FOUND_OR_DENIED", {});

/** The two programs that go on alone. A build has made one file of each beside this one. */
const isBuilt = extname(process.argv[1]) === ".js";
const DRIVER = isBuilt ? join(dirname(process.argv[1]), "studio-workflow.js") : join(dirname(process.argv[1]), "../packages/studio-core/scripts/studio-workflow.mjs");
/** Loads all of Pi, so only when a model is to be named. */
// @ts-expect-error TS5097: Node needs the extension.
const piHost = async () => (await import("../packages/studio-adapter-pi/src/runs.ts")).piRuns;

type At = Pick<TaskRequest, "studioRoot" | "projectId">;
/** Workflows that this process is just stopping, and attempts that it is just checking, with what ends that. */
const stopping = new Map<string, AbortController>();
const checking = new Map<string, AbortController>();
/** Another one who wants the same meanwhile is refused, and that ends nothing. */
async function during<T>(at: Map<string, AbortController>, id: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const own = new AbortController();
  const signal = AbortSignal.any([own.signal, ending.signal]);
  if (at.has(id)) return work(signal);
  at.set(id, own);
  try {
    return await work(signal);
  } finally {
    at.delete(id);
  }
}

/** Where each task of a project stands. Whatever is counted anywhere is counted from these. */
function rowsOf({ tasks, approvals }: Overview): TaskRow[] {
  const now = Date.now();
  const isCheckedNow = ({ attempt }: (typeof tasks)[number]) => attempt !== null && checking.has(attempt.attemptId);
  const moments = momentsOf(tasks, (standing) => ({ isAsking: approvals.some(({ taskId }) => taskId === standing.task.taskId), isBeingStopped: standing.workflow !== null && stopping.has(standing.workflow.workflowId), isBeingChecked: isCheckedNow(standing) }));
  return tasks.map((standing, index): TaskRow => {
    const { task, attempts, attempt, workflow, review, next } = standing;
    const isChecked = isCheckedNow(standing);
    const { moment, why } = moments[index];
    const isOver = workflow === null || isFlowOver(workflow);
    const until = attempt?.endedAt ? Date.parse(attempt.endedAt) : now;
    return {
      id: task.taskId, title: seenName(task.title), revision: task.revision, moment, why, waits: isWaiting(moment), lacks: task.lacks, waitsFor: task.waitsFor.map(({ taskId: on, title, reason }) => ({ id: on, title: title && seenName(title), reason })), attempts, isChecked: isChecked && moment === "checking", next,
      attempt: attempt && {
        id: attempt.attemptId, number: attempt.number, since: attempt.startedAt, end: attempt.endedAt === null ? null : { outcome: attempt.outcome, reason: attempt.reason },
        use: { minutes: attempt.startedAt === null ? 0 : Math.max(0, until - Date.parse(attempt.startedAt) - attempt.waitedMs) / 60_000, ofMinutes: attempt.minutes, tokens: attempt.requests.tokens, ofTokens: attempt.tokens, unknown: attempt.requests.unknown },
        step: attempt.step && { ...attempt.step, what: attempt.step.what && seenName(attempt.step.what) }, askedAt: attempt.askedAt,
      },
      workflow: isOver ? null : { id: workflow!.workflowId, model: workflow!.model, tasks: workflow!.tasks, left: workflow!.left, isPaused: workflow!.state === "paused", merge: workflow!.steps.flatMap(({ halt }) => (halt?.why === "unmerged" ? halt.about.flatMap(({ commit }) => (commit ? mergeOf(commit) : [])) : [])) },
      result: review && review.hasResult ? { changes: review.changes, standings: review.standings, obstacles: review.obstacles } : null,
    };
  });
}

async function list({ studioRoot, projectId }: At): Promise<TasksView> {
  const overview = await readOverview({ studioRoot, projectId });
  const { approvals } = overview;
  const rows = rowsOf(overview);
  return {
    project: projectId, rows, waits: rows.filter(({ waits }) => waits).length, isMoving: rows.some(({ moment }) => isMoving(moment)),
    questions: approvals.map(({ operationId, taskId, digest, number, askedAt, operation, marks }) => ({
      id: operationId, task: taskId, digest, number, askedAt, text: shownText(textOf(operation)), directory: shownText(operation.directory), seconds: operation.timeoutSeconds, marks, mayRepeat: marks.length === 0,
    })),
  };
}

async function counts({ studioRoot }: CountRequest): Promise<ProjectCount[]> {
  return [...await readOverviews(studioRoot)].map(([id, overview]) => {
    const rows = overview ? rowsOf(overview) : [];
    const waiting = rows.filter(({ waits }) => waits);
    return {
      id, waiting: overview && waiting.map(waitingMark), only: waiting.length === 1 ? waiting[0] : null,
      asking: waiting.filter(({ moment }) => moment === "asking").length, atWork: rows.filter(({ moment }) => isMoving(moment)).length,
    };
  });
}

function checkOf({ criterion, state, receipt, failedBefore, outdated }: CriterionStanding): TaskCheck {
  const { criterionId: id, kind, description } = criterion;
  const outcome = receipt?.outcome ?? null;
  const check: TaskCheck = { id, kind, description: seen(description), command: commandsOf({ criteria: [criterion] })[0]?.text ?? null, state, endedAt: receipt?.endedAt ?? null, exitCode: null, end: null, seconds: null, note: null, hasOutput: false, altered: [], failedBefore, isOutdated: state === "open" && outdated.length > 0 };
  if (!outcome) return check;
  if ("isThere" in outcome) return { ...check, end: outcome.isThere ? null : "noFile" };
  if ("note" in outcome) return { ...check, note: outcome.note };
  if (!("output" in outcome)) return { ...check, end: outcome.endedBy };
  const { exitCode, signal, endedBy, milliseconds, output, isAltered, changed } = outcome;
  return { ...check, exitCode, seconds: milliseconds / 1000, hasOutput: output !== "", end: endedBy !== "itself" ? endedBy : signal ? "signal" : isAltered ? "altered" : null, altered: isAltered ? (changed?.names ?? []).slice(0, 20).map(seenName) : [] };
}

async function detail({ studioRoot, projectId, home }: At & Pick<TaskRequest, "home">, taskId: string): Promise<TaskDetail> {
  const overview = await readOverview({ studioRoot, projectId });
  const index = overview.tasks.findIndex(({ task }) => task.taskId === taskId);
  const flow = overview.tasks[index]?.workflow;
  const row = rowsOf(overview)[index];
  const isGone = flow?.state === "running" && (await readWorkflow({ studioRoot, projectId, workflowId: flow.workflowId })).driver === null;
  const { taskId: id, title, revision, state, content, worked, origin, sessions } = await readTask({ studioRoot, projectId, taskId: taskId as StudioId<"task"> });
  const review = worked && await readReview({ studioRoot, projectId, attemptId: worked });
  return {
    id, title: seenName(title), revision, state, content, words: seenContent(content), isGone, command: row?.moment === "stuck" && home !== undefined ? commandFor(row.why, overview.tasks[index], { studioRoot, home }) : null, origin: origin && !isFromSet(origin) ? { session: origin.sessionId, entry: origin.entryId } : null, source: isFromSet(origin) ? { resource: `${origin.libraryId}/${origin.resourceId}`, version: origin.version, name: seenName(origin.name) } : null, chats: sessions.map(({ attemptId, number, sessionId }) => ({ attempt: attemptId, number, session: sessionId })), commands: commandsOf(content), lastNote: review ? review.decisions.findLast(({ decision }) => decision === "sentBack")?.note ?? null : null,
    review: review ? { attempt: worked, digest: review.result?.digest ?? null, commit: review.result?.commit.slice(0, 8) ?? null, checks: review.standings.map(checkOf), hasRoom: review.hasRoom } : null,
  };
}

async function changes({ studioRoot, projectId }: At, attempt: string, path?: string): Promise<{ digest: string; files: TaskFile[] }> {
  const { result, changes: found } = await readChanges({ studioRoot, projectId, attemptId: attempt as StudioId<"attempt">, ...(path === undefined ? {} : { path }) });
  return {
    digest: result.digest, files: found.map(({ path: name, kind, added, removed, patch, missing, marks, before, after }) => ({
      path: name, name: seenName(name), kind, added, removed, marks, missing, patch: patch === null ? null : seen(patch), modes: before && after && before.mode !== after.mode ? [before.mode, after.mode] : null,
    })),
  };
}

async function output({ studioRoot, projectId }: At, attempt: string, criterion: string): Promise<{ text: string }> {
  const { standings } = await readReview({ studioRoot, projectId, attemptId: attempt as StudioId<"attempt"> });
  const outcome = standings.find((one) => one.criterion.criterionId === criterion)?.receipt?.outcome;
  if (!outcome || !("output" in outcome)) throw hidden();
  return { text: seen(outcome.output) };
}

async function merge({ studioRoot, projectId }: At, attempt: string): Promise<TaskMerge> {
  const { status, conflicts, isResultTree, inTheWay, hasDrivers, result, into } = await previewMerge({ studioRoot, projectId, attemptId: attempt as StudioId<"attempt"> });
  // Without the folder, which is a path of this machine. It is for the project's own.
  return { status, conflicts: conflicts.map(seenName), isResultTree, inTheWay: inTheWay.map(seenName), hasDrivers, command: status === "merged" ? null : mergeOf(result.commit)[0] ?? null, branch: into.branch && seenName(into.branch) };
}

const startOf = async ({ studioRoot, projectId }: At, { tasks, model }: { tasks: readonly SeenTask[]; model: string }) =>
  ({ studioRoot, projectId, store: openDiskStore(studioRoot), by: "human" as const, host: await piHost(), model, tasks: tasks.map(({ task }) => ({ taskId: task })), release: true, driver: DRIVER });
/** Of another revision than the person has seen, nothing is planned or begun. */
async function assertRevisions({ studioRoot, projectId }: At, tasks: readonly SeenTask[]): Promise<void> {
  const now = new Map((await listTasks({ studioRoot, projectId })).map(({ taskId, revision }) => [taskId as string, revision]));
  if (tasks.some(({ task }) => !now.has(task))) throw hidden();
  if (tasks.some(({ task, revision }) => now.get(task) !== revision)) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "task.changed" }] }, { message: "This task has another revision by now. Look at it again." });
}
async function plan(at: At, request: Extract<TaskQuery, { action: "plan" }>): Promise<TaskPlan> {
  await assertRevisions(at, request.tasks);
  const { why, digest, model, tasks, others, first, unmerged } = await startWorkflow(await startOf(at, request));
  const chosen = new Set(tasks.map(({ task }) => task.taskId as string));
  const sum = (name: keyof Amounts) => tasks.reduce((all, { most }) => all + most[name], 0);
  const missing = first?.basis ? [...first.basis.changed, ...first.basis.untracked].map(seenName) : [];
  return {
    why, digest, model: model && { name: model.name, provider: model.provider, id: model.id, isPriced: model.isPriced }, most: tasks.length > 0 ? { attempts: sum("attempts"), minutes: sum("minutes"), tokens: sum("tokens") } : null, about: others.map(({ taskId }) => taskId),
    tasks: tasks.map(({ task, content, most }) => ({ id: task.taskId, title: seenName(task.title), after: [...new Set(content.dependencies.map(({ taskId }) => taskId as string))].filter((id) => chosen.has(id)), most, commands: commandsOf(content) })),
    merge: [...(first?.why === "unmerged" ? [first] : []), ...unmerged].map(({ task, basis }) => ({ task: task!.taskId, lines: basis!.standsOn!.flatMap(({ isIn, commit }) => (isIn ? [] : mergeOf(commit))) })),
    first: first && {
      why: first.why, commit: first.basis?.commit.slice(0, 8) ?? null, branch: first.basis?.branch ? seenName(first.basis.branch) : null, missing, ignored: (first.basis?.ignored ?? []).map(seenName),
    },
  };
}

/** A folder that was written without its "/" would be taken for one file. */
async function withFolders(root: string, paths: readonly string[] = []): Promise<string[]> {
  return Promise.all(paths.map(async (path) => (path.endsWith("/") || !await stat(join(root, path)).then((found) => found.isDirectory(), () => false) ? path : `${path}/`)));
}

/** Work that goes on after its answer was given: the server keeps this process as long. */
let working = 0;
const say = (message: object) => { if (process.connected) process.send!(message); };
const ending = new AbortController();
/** How long a check may take before the page gets an answer all the same. */
const CHECK_ANSWER_MS = 1500;

/**
 * What waited for this very acceptance goes on, within what the person agreed to
 * when they began all of it. When the process that drives it is there it sees
 * that by itself. Nothing is taken up that was paused, and nothing is tried
 * again but what can go on now. That the work is accepted holds in any case.
 */
async function goOnAfter({ studioRoot, projectId }: At, attempt: string): Promise<{ driving?: Driving["status"] }> {
  try {
    const { task: { taskId } } = await readReview({ studioRoot, projectId, attemptId: attempt as StudioId<"attempt"> });
    for (const { workflowId, tasks, state } of await listWorkflows({ studioRoot, projectId })) {
      if (!["idle", "running"].includes(state) || !tasks.some((one) => one.taskId === taskId)) continue;
      if ((await readWorkflow({ studioRoot, projectId, workflowId })).state !== "idle") continue;
      const { driving } = await continueWorkflow({ studioRoot, projectId, workflowId, by: "human", apply: true, driver: DRIVER });
      return driving ? { driving: driving.status } : {};
    }
  } catch (error) {
    // The page shows that it stands still, with the button that lets it go on.
    if (!(error instanceof StudioError)) logOf(error);
  }
  return {};
}

/** Does what a person has decided, and gives what is worth knowing of it besides the view. */
async function carryOut(at: At & { root: string }, order: TaskOrder): Promise<Omit<TaskDone, "isRepeated" | "view">> {
  const { studioRoot, projectId } = at;
  const person = { studioRoot, projectId, by: "human" as const, apply: true };
  const store = openDiskStore(studioRoot);
  switch (order.action) {
    case "write": {
      const { limits, ...content } = order.content;
      const task = { schemaVersion: 1, ...content, allowedChanges: await withFolders(at.root, content.allowedChanges), ...(limits ? { limits } : {}) };
      const taskId = order.task as StudioId<"task">;
      const { origin } = order;
      const { status, revision, cycle } = order.revision === null
        ? await createTask({ ...person, task, taskId, ...(origin ? { origin: { sessionId: origin.session, entryId: origin.entry } } : {}) })
        : await reviseTask({ ...person, taskId, revision: order.revision, task });
      if (cycle) {
        // By its place in what was sent, because no error holds a title.
        const index = content.dependencies?.findIndex((dependency) => dependency.taskId === cycle[1].taskId);
        throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: `/dependencies/${index}/taskId`, rule: "dependency.cycle" }] }, { message: "These tasks would wait for each other." });
      }
      return { status, revision };
    }
    case "start": {
      await assertRevisions(at, order.tasks);
      const { why, driving } = await startWorkflow({ ...await startOf(at, order), digest: order.digest, apply: true });
      if (why) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: `start.${why}` }] }, { message: "It cannot begin as it stands now." });
      return { driving: driving!.status };
    }
    case "use": return { made: (await draftTaskSet({ ...person, store, release: releaseOf(order) })).tasks.map(({ taskId }) => taskId) };
    case "answer": {
      const { status } = await answerApproval({ ...person, operationId: order.question as StudioId<"operation">, digest: order.digest, answer: order.answer, ...(order.note === undefined ? {} : { note: order.note }) });
      if (status === "late" || status === "refused") throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: `approval.${status}` }] }, { message: status === "late" ? "Nobody waits for this answer any more, or there was another one." : "This can only be allowed once." });
      return { status };
    }
    case "judge":
      await judgeCriterion({ ...person, attemptId: order.attempt as StudioId<"attempt">, digest: order.digest, criterionId: order.criterion, isPassed: order.isPassed, ...(order.note === undefined ? {} : { note: order.note }) });
      return {};
    case "check": {
      const { status, why } = await during(checking, order.attempt, (signal) => checkResult({ ...person, attemptId: order.attempt as StudioId<"attempt">, digest: order.digest, revision: order.revision, criteria: [order.criterion], signal }));
      if (why) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: `check.${why}` }] }, { message: "This cannot be checked as it stands now." });
      return { status };
    }
    case "stopCheck":
      await readReview({ studioRoot, projectId, attemptId: order.attempt as StudioId<"attempt"> });
      checking.get(order.attempt)?.abort();
      return {};
    case "accept":
    case "sendBack": {
      const given = { ...person, attemptId: order.attempt as StudioId<"attempt">, revision: order.revision };
      const { status } = order.action === "accept" ? await acceptResult({ ...given, digest: order.digest }) : await sendBack({ ...given, note: order.note, goesOn: order.goesOn, ...(order.digest === undefined ? {} : { digest: order.digest }) });
      if (status === "refused") throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "result.notAcceptable" }] }, { message: "This cannot be accepted as it stands now." });
      return { status, ...(order.action === "accept" ? await goOnAfter(at, order.attempt) : {}) };
    }
    case "goOn": {
      const { status, driving } = await continueWorkflow({ ...person, workflowId: order.workflow as StudioId<"workflow">, driver: DRIVER, again: order.again ? [{ taskId: order.again.task, after: order.again.after }] : [] });
      return { status, ...(driving ? { driving: driving.status } : {}) };
    }
    case "pause": return { status: (await pauseWorkflow({ ...person, workflowId: order.workflow as StudioId<"workflow"> })).status };
    case "cancel": return { status: (await during(stopping, order.workflow, () => cancelWorkflow({ ...person, store, workflowId: order.workflow as StudioId<"workflow"> }))).status };
    case "giveUp": return { status: (await cancelTask({ ...person, taskId: order.task as StudioId<"task">, revision: order.revision })).status };
  }
}

async function order({ studioRoot, projectId, root, ...given }: Extract<TaskRequest, { request: string }>): Promise<TaskDone> {
  const at = { studioRoot, projectId, root };
  const { request, ...content } = given;
  const once = doOnce({ studioRoot, requestId: request, content: { projectId, ...content } }, () => carryOut(at, given as TaskOrder));
  const answer = async (done: Awaited<typeof once> | null): Promise<TaskDone> => ({ isRepeated: done?.isRepeated ?? false, ...(done && !done.isRepeated ? done.value : {}), view: await list(at) });
  if (given.action !== "check") return answer(await once);
  // Its end is seen in the view, however long it takes.
  working += 1;
  const isDone = once.then(() => {}, (error: unknown) => { if (!(error instanceof StudioError)) logOf(error); }).finally(() => { working -= 1; say({ working }); });
  say({ working });
  return answer(await Promise.race([once, Promise.race([isDone, delay(CHECK_ANSWER_MS)]).then(() => null)]));
}

const BACKUPS = "backups";
async function upgrade({ studioRoot }: At, apply: boolean): Promise<TaskUpgrade> {
  const to = join(studioRoot, BACKUPS);
  if (apply) await mkdir(to, { recursive: true });
  const { status, from, to: latest, backup } = await upgradeTasks({ studioRoot, to: apply ? to : studioRoot, apply });
  return { status, from, to: latest, backup: backup && `${BACKUPS}/${basename(backup)}` };
}

type AnyRequest = TaskRequest | KeepRequest | SetRequest | CountRequest | BackupRequest | DoctorRequest;
async function work(request: AnyRequest, signal: AbortSignal): Promise<object> {
  if ("counts" in request) return counts(request);
  if (isDoctorRequest(request)) return doctorWork(request, AbortSignal.any([signal, ending.signal]), (progress) => say({ progress }));
  // It ends with the server, and then leaves nothing half done.
  if (isBackupRequest(request)) return backupWork(request, AbortSignal.any([signal, ending.signal]), (progress) => say({ progress }));
  if (isSetRequest(request)) return setWork(request);
  if (isKeepRequest(request)) return keepWork(request, signal);
  if ("request" in request) return order(request);
  switch (request.action) {
    case "list": return list(request);
    case "task": return detail(request, request.task);
    case "changes": return changes(request, request.attempt, request.path);
    case "output": return output(request, request.attempt, request.criterion);
    case "merge": return merge(request, request.attempt);
    case "plan": return plan(request, request);
    case "upgrade": return upgrade(request, request.apply);
  }
}

let pending = 0;
const leave = () => { if (!process.connected && pending === 0 && working === 0) process.exit(0); };
/** What somebody still waits for, by its number. */
const asked = new Map<number, AbortController>();
process.on("message", (message: { id: number; request: AnyRequest } | { cancel: number }) => {
  if ("cancel" in message) return asked.get(message.cancel)?.abort();
  const { id, request } = message;
  const own = new AbortController();
  asked.set(id, own);
  pending += 1;
  void work(request, own.signal).then(
    (answer) => say({ id, code: 0, text: JSON.stringify(answer) }),
    (error: unknown) => {
      const known = toStudioError(error);
      if (known.code === "UNKNOWN" || known.code === "INTEGRITY_FAILED") logOf(error);
      say({ id, code: 3, text: JSON.stringify(known.toPublic()) });
    },
  ).finally(() => { asked.delete(id); pending -= 1; leave(); });
});
/** What a person has decided is still brought to its end, and a check is stopped. */
const LAST_WORDS_MS = 120_000;
process.on("disconnect", () => {
  ending.abort();
  leave();
  setInterval(leave, 200);
  setTimeout(() => process.exit(1), LAST_WORDS_MS);
});
