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
  acceptResult, answerApproval, cancelTask, cancelWorkflow, checkResult, continueWorkflow, createTask, doOnce, judgeCriterion, marksOf, pauseWorkflow, previewMerge, readChanges, readOverview, readOverviews, readReview, readTask, readWorkflow, reviseTask,
  sendBack, shownText, startWorkflow, textOf, upgradeTasks, wordsOf,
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
import { type KeepRequest, isKeepRequest, keepWork } from "./studio-keep.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { seen, seenName } from "./studio-seen.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { type Moment, isMoving, isWaiting, momentOf, waitingMark } from "./studio-task-moments.ts";

// What the page asks for

export type TaskQuery =
  | { action: "list" }
  | { action: "task"; task: string }
  /** `path`: only this file, and more of it. */
  | { action: "changes"; attempt: string; path?: string }
  /** What a check printed. */
  | { action: "output"; attempt: string; criterion: string }
  | { action: "merge"; attempt: string }
  /** What a start would be. */
  | { action: "plan"; task: string; revision: number; model: string }
  | { action: "upgrade"; apply: boolean };
/** Where a passage begins: the chat, and the message in it if that had an ID already. */
export interface Passage { session: string; entry: string | null }
/** Each says what the person has seen, and has an ID (`request`) by which it is done once. */
export type TaskOrder = { request: string } & (
  /** `revision` is null for a new one, whose ID the page has made up. */
  | { action: "write"; task: string; revision: number | null; content: Partial<TaskContent>; /** The passage that a new one was written from, by Pi's IDs. */ origin?: Passage }
  | { action: "start"; task: string; revision: number; model: string; digest: string }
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
export type TaskRequest = (TaskQuery | TaskOrder) & { studioRoot: string; projectId: StudioId<"project">; /** The project's folder. */ root: string };

/** How many things wait in each project of the Studio. Only the person's own page may ask. */
export interface CountRequest { counts: true; studioRoot: string }

// What it gets. No path of this machine is in any of it, but for what the person or the agent wrote.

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
  attempt: null | { id: string; number: number; since: string | null; end: { outcome: RunOutcome | null; reason: string | null } | null; use: { minutes: number; ofMinutes: number; tokens: number; ofTokens: number; /** Requests of which nobody knows what they used. */ unknown: number } };
  /** The person has had a check run once more, by itself, and its end is not known yet. */
  isChecked: boolean;
  /** What one more attempt may use. */
  next: Amounts | null;
  /** The one that is not over. `tasks`: how many it has. */
  workflow: null | { id: string; model: string; tasks: number; isPaused: boolean; /** What the person has to merge first. */ merge: string[] };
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
  content: TaskContent;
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
  origin: Passage | null;
  /** The chat of each attempt that got as far as one. */
  chats: { attempt: string; number: number; session: string }[];
  /** Of all these chats those that Pi Web does not have any more. Said by the server: no path comes here. */
  gone?: string[];
}
export interface TaskCommand { id: string; text: Shown; directory: string; seconds: number; marks: Mark[] }
export interface TaskPlan {
  why: NoWorkflow | null;
  digest: string | null;
  model: { name: string; provider: string; id: string; isPriced: boolean } | null;
  most: Amounts | null;
  commands: TaskCommand[];
  /** Where it would begin. `why`: what keeps it from that now. */
  first: null | { why: Claim["why"]; commit: string | null; branch: string | null; /** Not committed, so not in it. */ missing: string[]; ignored: string[]; merge: string[] };
}
export interface TaskMerge extends Pick<MergePreview, "status" | "conflicts" | "isResultTree" | "inTheWay" | "hasDrivers"> { command: string | null; branch: string | null }
export type TaskDone = { /** It was done before, or somebody is at it: see `view`. */ isRepeated: boolean; view: TasksView; revision?: number; driving?: Driving["status"]; status?: string };
export interface TaskUpgrade { status: "changed" | "unchanged"; from: number; to: number; backup: string | null }

const mergeOf = (commit: string) => `git merge --no-ff ${commit}`;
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
  return tasks.map((standing): TaskRow => {
    const { task, attempts, attempt, workflow, review, next } = standing;
    const isChecked = attempt !== null && checking.has(attempt.attemptId);
    const { moment, why } = momentOf(standing, { isAsking: approvals.some(({ taskId }) => taskId === task.taskId), isBeingStopped: workflow !== null && stopping.has(workflow.workflowId), isBeingChecked: isChecked });
    const isOver = !workflow?.isCurrent || ["done", "stopped", "cancelled"].includes(workflow.state);
    const until = attempt?.endedAt ? Date.parse(attempt.endedAt) : now;
    return {
      id: task.taskId, title: task.title, revision: task.revision, moment, why, waits: isWaiting(moment), lacks: task.lacks, waitsFor: task.waitsFor.map(({ taskId: on, title, reason }) => ({ id: on, title, reason })), attempts, isChecked: isChecked && moment === "checking", next,
      attempt: attempt && {
        id: attempt.attemptId, number: attempt.number, since: attempt.startedAt, end: attempt.endedAt === null ? null : { outcome: attempt.outcome, reason: attempt.reason },
        use: { minutes: attempt.startedAt === null ? 0 : Math.max(0, until - Date.parse(attempt.startedAt) - attempt.waitedMs) / 60_000, ofMinutes: attempt.minutes, tokens: attempt.requests.tokens, ofTokens: attempt.tokens, unknown: attempt.requests.unknown },
      },
      workflow: isOver ? null : { id: workflow!.workflowId, model: workflow!.model, tasks: workflow!.tasks, isPaused: workflow!.state === "paused", merge: workflow!.steps.flatMap(({ halt }) => (halt?.why === "unmerged" ? halt.about.flatMap(({ commit }) => (commit ? [mergeOf(commit)] : [])) : [])) },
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

const commandsOf = ({ criteria }: Pick<TaskContent, "criteria">): TaskCommand[] => criteria.flatMap((criterion) => {
  if (criterion.kind !== "command") return [];
  const text = wordsOf(criterion.run);
  return [{ id: criterion.criterionId, text: shownText(text), directory: criterion.directory ?? "", seconds: criterion.timeoutSeconds, marks: marksOf(text) }];
});

function checkOf({ criterion: { criterionId: id, kind, description }, state, receipt, failedBefore, outdated }: CriterionStanding): TaskCheck {
  const outcome = receipt?.outcome ?? null;
  const check: TaskCheck = { id, kind, description, state, endedAt: receipt?.endedAt ?? null, exitCode: null, end: null, seconds: null, note: null, hasOutput: false, altered: [], failedBefore, isOutdated: state === "open" && outdated.length > 0 };
  if (!outcome) return check;
  if ("isThere" in outcome) return { ...check, end: outcome.isThere ? null : "noFile" };
  if ("note" in outcome) return { ...check, note: outcome.note };
  if (!("output" in outcome)) return { ...check, end: outcome.endedBy };
  const { exitCode, signal, endedBy, milliseconds, output, isAltered, changed } = outcome;
  return { ...check, exitCode, seconds: milliseconds / 1000, hasOutput: output !== "", end: endedBy !== "itself" ? endedBy : signal ? "signal" : isAltered ? "altered" : null, altered: isAltered ? (changed?.names ?? []).slice(0, 20).map(seenName) : [] };
}

async function detail({ studioRoot, projectId }: At, taskId: string): Promise<TaskDetail> {
  const flow = (await readOverview({ studioRoot, projectId })).tasks.find(({ task }) => task.taskId === taskId)?.workflow;
  const isGone = flow?.state === "running" && (await readWorkflow({ studioRoot, projectId, workflowId: flow.workflowId })).driver === null;
  const { taskId: id, title, revision, state, content, worked, origin, sessions } = await readTask({ studioRoot, projectId, taskId: taskId as StudioId<"task"> });
  const review = worked && await readReview({ studioRoot, projectId, attemptId: worked });
  return {
    id, title, revision, state, content, isGone, origin: origin && { session: origin.sessionId, entry: origin.entryId }, chats: sessions.map(({ attemptId, number, sessionId }) => ({ attempt: attemptId, number, session: sessionId })), commands: commandsOf(content), lastNote: review ? review.decisions.findLast(({ decision }) => decision === "sentBack")?.note ?? null : null,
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
  return { status, conflicts: conflicts.map(seenName), isResultTree, inTheWay: inTheWay.map(seenName), hasDrivers, command: status === "merged" ? null : mergeOf(result.commit), branch: into.branch };
}

const startOf = async ({ studioRoot, projectId }: At, { task, model }: { task: string; model: string }) =>
  ({ studioRoot, projectId, store: openDiskStore(studioRoot), by: "human" as const, host: await piHost(), model, tasks: [{ taskId: task }], release: true, driver: DRIVER });
/** Of another revision than the person has seen, nothing is planned or begun. */
async function assertRevision({ studioRoot, projectId }: At, task: string, revision: number): Promise<void> {
  const now = await readTask({ studioRoot, projectId, taskId: task as StudioId<"task"> });
  if (now.revision !== revision) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "task.changed" }] }, { message: "This task has another revision by now. Look at it again." });
}
async function plan(at: At, request: Extract<TaskQuery, { action: "plan" }>): Promise<TaskPlan> {
  await assertRevision(at, request.task, request.revision);
  const { why, digest, model, tasks, first } = await startWorkflow(await startOf(at, request));
  const missing = first?.basis ? [...first.basis.changed, ...first.basis.untracked].map(seenName) : [];
  return {
    why, digest, model: model && { name: model.name, provider: model.provider, id: model.id, isPriced: model.isPriced }, most: tasks[0]?.most ?? null, commands: tasks[0] ? commandsOf(tasks[0].content) : [],
    first: first && {
      why: first.why, commit: first.basis?.commit.slice(0, 8) ?? null, branch: first.basis?.branch ?? null, missing, ignored: (first.basis?.ignored ?? []).map(seenName),
      merge: first.why === "unmerged" ? first.basis!.standsOn!.flatMap(({ isIn, commit }) => (isIn ? [] : [mergeOf(commit)])) : [],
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
      await assertRevision(at, order.task, order.revision);
      const { why, driving } = await startWorkflow({ ...await startOf(at, order), digest: order.digest, apply: true });
      if (why) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: `start.${why}` }] }, { message: "It cannot begin as it stands now." });
      return { driving: driving!.status };
    }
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
      return { status };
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

type AnyRequest = TaskRequest | KeepRequest | CountRequest | BackupRequest;
async function work(request: AnyRequest, signal: AbortSignal): Promise<object> {
  if ("counts" in request) return counts(request);
  // It ends with the server, and then leaves nothing half done.
  if (isBackupRequest(request)) return backupWork(request, AbortSignal.any([signal, ending.signal]), (progress) => say({ progress }));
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
