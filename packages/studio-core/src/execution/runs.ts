// The run of an attempt (M4-ADR-0052, 0055): what it would be, starting its
// runner, what happened in it, and stopping it. What the runner itself does is
// in runner.ts.
//
// Nothing that was said is kept here, only names of what is in the host's own
// session file. The handoff is the exception: it is what Studio itself said.

import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StudioError, type PublicError } from "#protocol/errors.ts";
import type { StudioId } from "#protocol/ids.ts";
import type { HostEvent, RunHost, RunModel } from "#protocol/run.ts";
import { type AppliedSkills, readAppliedSkills } from "#project/applied-skills.ts";
import { assertReader, hidden } from "#registry/projects.ts";
import { disk, statOrNull } from "#storage/files.ts";
import type { RunOutcome } from "#execution/attempt-rules.ts";
import { attemptFor, attemptRecords, isLive, now, writeRunEvent } from "#execution/attempt-records.ts";
import { type Attempt, type AttemptRequest, type Heard, type Report, asRunner, attemptOf, current, giveUpAttempt, observe, runIdOf, writeOver } from "#execution/attempts.ts";
import { type ReadHandle, keptExecution } from "#execution/database.ts";
import { type EarlierAttempt, type Handoff, handoffOf } from "#execution/handoff.ts";
import { ATTEMPT_VARIABLE, signalAttempt } from "#execution/processes.ts";
import { startAlone } from "#execution/programs.ts";
import { standingsOf } from "#execution/receipts.ts";
import { decisionsOf, resultsOf, snapshotIn } from "#execution/result-records.ts";
import type { StepOptions } from "#execution/steps.ts";
import type { TaskContent } from "#execution/task-content.ts";
import { type CommandRecord, commandRecords } from "#execution/operations.ts";
import { assertPerson, damaged, revisionOf, taskFor } from "#execution/tasks.ts";
import { type OwnPlace, ownPlace } from "#execution/own-place.ts";

/** Which host, model and rules a run was made with. */
export interface RunProfile {
  host: string;
  hostVersion: string;
  model: string;
  gate: number;
  /** The digest of the rules for commands, and their version. Not in runs of an older Studio, which had none. */
  policy?: string;
  policyVersion?: number;
  node: string;
}
export interface RunEvent extends Required<HostEvent> { seq: number; recordedAt: string }
export interface Run {
  runId: StudioId<"run">;
  attemptId: StudioId<"attempt">;
  startedAt: string;
  endedAt: string | null;
  profile: RunProfile;
  handoff: Handoff;
  /** The host's own. For the person at the machine: no route may give the path. `isThere`: its file was written, and nobody has deleted it. */
  session: { id: string; path: string; isThere: boolean } | null;
  outcome: RunOutcome | null;
  reason: string | null;
  events: RunEvent[];
  /** Every command that was asked for, but for those that nobody could have been shown. */
  commands: CommandRecord[];
  requests: Requests;
}
export interface Requests {
  sent: number;
  /** What the provider counted. More was used when `unknown` is not 0. */
  tokens: number;
  /** Requests whose use nobody knows: the provider did not say, or no answer came. */
  unknown: number;
}

/** The end of a request that was written down, but stopped before it was sent. */
export const NOT_SENT = "notSent";
/** What a run has used, whatever the order in which it was told. */
export function requestsOf(events: readonly Pick<HostEvent, "type" | "payload">[]): Requests {
  const ends = events.filter(({ type }) => type === "usage.reported");
  const sent = events.filter(({ type }) => type === "studio.run/requested").length - ends.filter(({ payload }) => payload?.stopReason === NOT_SENT).length;
  const counted = ends.flatMap(({ payload }) => (typeof payload?.tokens === "number" && payload.stopReason !== NOT_SENT ? [payload.tokens] : []));
  return { sent, tokens: counted.reduce((sum, tokens) => sum + tokens, 0), unknown: sent - counted.length };
}

interface RunRow { run_id: StudioId<"run">; attempt_id: StudioId<"attempt">; started_at: string; ended_at: string | null; profile: string; handoff: string; session_id: string | null; session_path: string | null; outcome: RunOutcome | null; reason: string | null }
interface EventRow { seq: number; event_key: string; type: string; occurred_at: string; recorded_at: string; payload: string }
function runIn(handle: ReadHandle, attemptId: string): Run | null {
  const row = handle.get<RunRow>("SELECT * FROM runs WHERE attempt_id = ?", attemptId);
  if (!row) return null;
  try {
    const events = handle.all<EventRow>("SELECT seq, event_key, type, occurred_at, recorded_at, payload FROM run_events WHERE run_id = ? ORDER BY seq", row.run_id).map((event) => ({
      seq: event.seq, key: event.event_key, type: event.type, occurredAt: event.occurred_at, recordedAt: event.recorded_at, payload: JSON.parse(event.payload) as RunEvent["payload"],
    }));
    return {
      runId: row.run_id, attemptId: row.attempt_id, startedAt: row.started_at, endedAt: row.ended_at, profile: JSON.parse(row.profile) as RunProfile, handoff: JSON.parse(row.handoff) as Handoff,
      session: row.session_id === null ? null : { id: row.session_id, path: row.session_path!, isThere: false }, outcome: row.outcome, reason: row.reason, events, commands: commandRecords(handle, "operations.run_id = ?", row.run_id), requests: requestsOf(events),
    };
  } catch (error) {
    throw damaged(error);
  }
}

/** An attempt with its run, if it ever had one. */
export async function readRun({ studioRoot, projectId, attemptId }: AttemptRequest): Promise<{ attempt: Attempt; run: Run | null; stopRequestedAt: string | null }> {
  await assertReader(studioRoot, projectId);
  const found = await keptExecution.read(studioRoot, (handle) => ({
    record: attemptFor(handle, attemptId, projectId), run: runIn(handle, attemptId),
    stopRequestedAt: handle.get<{ requested_at: string }>("SELECT requested_at FROM stop_requests WHERE attempt_id = ?", attemptId)?.requested_at ?? null,
  }));
  if (!found) throw hidden();
  if (found.run?.session) found.run.session.isThere = await statOrNull(found.run.session.path).then(Boolean, () => false);
  return { attempt: attemptOf((await observe([found.record]))[0]), run: found.run, stopRequestedAt: found.stopRequestedAt };
}

/** Everything that a run is given, from what is written down and what stands in its work tree. */
export interface Prepared {
  /** The project's folder in the work tree. */
  folder: string;
  title: string;
  task: TaskContent;
  taskRevision: number;
  place: OwnPlace;
  limits: { minutes: number; tokens: number };
  handoff: Handoff;
  skills: AppliedSkills;
}
const NOTES = ["AGENTS.md", "CLAUDE.md"];
/** The Skills are named by their folders below .studio/resources/, whose names say which they are. */
const nameOf = (directory: string) => directory.slice(directory.lastIndexOf("/") + 1);

export async function prepareRun({ studioRoot, store, attemptId }: StepOptions & { attemptId: StudioId<"attempt"> }): Promise<Prepared> {
  const found = await keptExecution.read(studioRoot, (handle) => {
    const { place, attempt } = attemptFor(handle, attemptId, null);
    const snapshot = snapshotIn(handle, attemptId);
    if (!attempt || !snapshot) return null;
    const earlier = attemptRecords(handle, null, "task_id = ?", attempt.taskId).flatMap(({ place: { branch, attemptId: id }, attempt: one }): EarlierAttempt[] => {
      if (!one || one.number >= attempt.number || one.endedAt === null || one.startedAt === null) return [];
      const run = handle.get<{ outcome: RunOutcome | null; reason: string | null }>("SELECT outcome, reason FROM runs WHERE attempt_id = ?", id);
      const usedOf = (name: string) => one.reservations.find(({ dimension }) => dimension === name)?.used ?? null;
      return [{ number: one.number, taskRevision: one.revision, ended: run?.outcome ?? one.status, reason: run?.reason ?? null, used: { minutes: usedOf("minutes"), tokens: usedOf("tokens") }, branch }];
    });
    const { task } = taskFor(handle, attempt.taskId, null);
    const last = decisionsOf(handle, attempt.taskId).at(-1);
    const result = last?.resultId ? resultsOf(handle, last.attemptId).find(({ resultId }) => resultId === last.resultId) : undefined;
    const sentBack = last?.decision === "sentBack" && last.note !== null ? {
      attempt: attemptFor(handle, last.attemptId, null).attempt!.number, note: last.note, checks: result ? standingsOf(handle, result, task).flatMap(({ criterion: { criterionId }, state }) => (state === "open" ? [] : [{ criterionId, state }])) : [],
    } : null;
    return { place, attempt, sentBack, snapshot, earlier: earlier.sort((a, b) => a.number - b.number), task: revisionOf(handle, attempt.taskId, attempt.revision) };
  });
  if (!found) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "attempt.notReady" }] }, { message: "The work tree of this attempt is not complete, or its task is gone, so there is nothing to begin with. See: studio task reconcile" });
  const { attempt, snapshot, earlier, task, sentBack } = found;
  const place = await ownPlace(studioRoot, found.place);
  const folder = resolve(place.path, place.prefix);
  const skills = await readAppliedSkills({ studioRoot, store, projectId: place.projectId, directory: folder });
  const notes: string[] = [];
  for (const name of NOTES) if ((await disk(statOrNull(join(folder, name))))?.isFile()) notes.push(name);
  const reserved = (name: string) => attempt.reservations.find(({ dimension }) => dimension === name)!.reserved;
  const limits = { minutes: reserved("minutes"), tokens: reserved("tokens") };
  return {
    folder, title: task.title, task, taskRevision: attempt.revision, place, limits, skills,
    handoff: handoffOf({ taskId: attempt.taskId, taskRevision: attempt.revision, task, attemptNumber: attempt.number, limits, snapshot, skills: skills.directories.map(nameOf), notes, earlier, sentBack, goesOnFrom: attempt.basis.goesOn?.attemptNumber ?? null, lacking: attempt.basis.standsOn?.flatMap(({ taskId, isIn }) => (isIn ? [] : [taskId])) ?? [] }),
  };
}

export interface RunRequest extends AttemptRequest, StepOptions {
  host: RunHost;
  /** As the host names it. There is none that is taken when nobody says so. */
  model: string;
  by: "human";
}
/** `attempt`: its work tree is not complete, somebody has begun it, or it has ended. `credentials`: the host has none for this model. */
export type NoRun = "attempt" | "model" | "credentials";
export interface RunPreview {
  why: NoRun | null;
  attempt: Attempt;
  model: RunModel | null;
  host: Pick<RunHost, "name" | "version">;
  /** Null when it could not begin anyway. */
  prepared: Prepared | null;
}

/** What would be run, and everything that the agent would be told. Asks no model and writes nothing. */
export async function previewRun({ projectId, by, host, model: name, ...options }: RunRequest): Promise<RunPreview> {
  assertPerson(by);
  const { studioRoot, attemptId } = options;
  const { attempt } = await readRun({ studioRoot, projectId, attemptId });
  const answer = { attempt, host: { name: host.name, version: host.version } };
  if (attempt.standing !== "waiting") return { ...answer, why: "attempt", model: null, prepared: null };
  const [prepared, model] = [await prepareRun(options), await host.describe(name)];
  return { ...answer, why: !model ? "model" : model.credentials === null ? "credentials" : null, model, prepared };
}

export interface RunStart extends RunPreview {
  /** `unknown`: the runner was started, but has not said that it has begun. */
  status: "started" | "refused" | "failed" | "unknown";
  runId: StudioId<"run"> | null;
  /** Why it has not begun, as the runner said it. */
  error?: PublicError;
}
const START_MS = 60_000;

/**
 * Starts the runner of an attempt, a process of its own, and waits until it has
 * begun. It goes on when this process, its terminal or Pi Web ends. `runner` is
 * the script; what it is given holds no text of the task.
 */
export async function startRun({ runner, ...request }: RunRequest & { runner: string }): Promise<RunStart> {
  const preview = await previewRun(request);
  if (preview.why) return { ...preview, status: "refused", runId: null };
  const { studioRoot, attemptId, model } = request;
  const given = JSON.stringify({ studioRoot: resolve(studioRoot), attemptId, fence: preview.attempt.fence, model });
  // In no folder of the project: nothing there may count for the runner itself.
  const line = await startAlone(process.execPath, ["--no-warnings", "--experimental-strip-types", runner, given], { cwd: "/", env: { ...process.env, [ATTEMPT_VARIABLE]: attemptId }, timeoutMs: START_MS });
  const said = line === null ? null : JSON.parse(line) as { runId?: StudioId<"run">; error?: PublicError };
  const { attempt } = await readRun({ studioRoot, projectId: null, attemptId });
  if (said?.runId) return { ...preview, attempt, status: "started", runId: said.runId };
  return { ...preview, attempt, status: said ? "failed" : "unknown", runId: null, ...(said?.error ? { error: said.error } : {}) };
}

// What the runner writes down. Each is refused when the attempt is not its own any more.

/** Writes the run down before anything of it happens. */
export async function beginRun({ runId, profile, handoff, ...report }: Report & { runId: StudioId<"run">; profile: RunProfile; handoff: Handoff }): Promise<Heard> {
  return (await asRunner(report, "begin", (handle) => {
    const startedAt = now();
    handle.run("INSERT INTO runs (run_id, attempt_id, started_at, profile, handoff) VALUES (?, ?, ?, ?, ?)", runId, report.attemptId, startedAt, JSON.stringify(profile), JSON.stringify(handoff));
    writeRunEvent(handle, runId, { key: "begin", type: "run.started", occurredAt: startedAt });
  })).heard;
}
/** Says which session of the host it is, before the first request. */
export async function linkSession({ session: { sessionId, path }, ...report }: Report & { session: { sessionId: string; path: string } }): Promise<Heard> {
  return (await asRunner(report, "session", (handle) => {
    const runId = runIdOf(handle, report.attemptId);
    handle.run("UPDATE runs SET session_id = ?, session_path = ? WHERE run_id = ?", sessionId, path, runId);
    writeRunEvent(handle, runId, { key: "session", type: "session.created", occurredAt: now(), payload: { sessionId } });
  })).heard;
}
/** Adds what is new. An event that was told before is not written again, and the order of telling is the order that stays. */
export async function tellEvents({ events, ...report }: Report & { events: readonly HostEvent[] }): Promise<Heard> {
  return (await asRunner(report, "events", (handle) => {
    const runId = runIdOf(handle, report.attemptId);
    for (const event of events) writeRunEvent(handle, runId, event);
  })).heard;
}
/** Whether the attempt is still the runner's, and whether a person wants it to stop. */
export async function hearFor(report: Report): Promise<"goOn" | "stop" | "late"> {
  return await keptExecution.read(report.studioRoot, (handle) => {
    if (current(handle, report)?.attempt?.status !== "running") return "late";
    return handle.get("SELECT 1 FROM stop_requests WHERE attempt_id = ?", report.attemptId) ? "stop" : "goOn";
  }) ?? "late";
}

export interface StopOptions extends AttemptRequest, StepOptions {
  by: "human";
  apply?: boolean;
  /** How long the runner may take to stop by itself. */
  waitMs?: number;
  /** After it was told by the system to end, and again after it was ended. */
  graceMs?: number;
}
export interface Stopping {
  /**
   * `stopped`: it is known that nothing of it is running. `unchanged`: that was so
   * before. `unconfirmed`: the request stands, but nobody can say that nothing of
   * it writes any more; `attempt` says why.
   */
  status: "stopped" | "unchanged" | "unconfirmed";
  isWritten: boolean;
  attempt: Attempt;
  outcome: RunOutcome | null;
}
const LOOK_MS = 250;

/**
 * Stops an attempt, for a person. The wish is written down first, and reaches
 * the runner wherever it was started. If it does not end by itself, it is ended.
 * Only what was looked at again afterwards is said to have stopped.
 */
export async function stopAttempt({ projectId, attemptId, by, apply = false, waitMs = 20_000, graceMs = 5_000, ...options }: StopOptions): Promise<Stopping> {
  const { studioRoot } = options;
  assertPerson(by);
  await assertReader(studioRoot, projectId);
  const recorded = async () => {
    const found = await keptExecution.read(studioRoot, (handle) => ({
      record: attemptFor(handle, attemptId, projectId), outcome: handle.get<{ outcome: RunOutcome | null }>("SELECT outcome FROM runs WHERE attempt_id = ?", attemptId)?.outcome ?? null,
    }));
    if (!found) throw hidden();
    return found;
  };
  const look = async () => {
    for (let found = await recorded(); ;) {
      const seen = { ...found, observed: (await observe([found.record]))[0] };
      if (!isLive(seen.record) || seen.observed.processes.length > 0) return seen;
      // The ledger was read before the processes. Whoever is gone by now may have begun, or said its last word, in between.
      found = await recorded();
      if (JSON.stringify([found.record.lease, found.record.attempt?.status]) === JSON.stringify([seen.record.lease, seen.record.attempt?.status])) return seen;
    }
  };
  let first = await look();
  const answer = ({ observed, outcome }: typeof first, status: Stopping["status"], isWritten: boolean): Stopping => ({ status, isWritten, attempt: attemptOf(observed), outcome });
  if (first.observed.standing === "closed") return answer(first, "unchanged", false);
  if (!apply) return answer(first, "stopped", false);
  await keptExecution.change(studioRoot, (handle) => {
    if (isLive(attemptFor(handle, attemptId, projectId))) handle.run("INSERT INTO stop_requests (attempt_id, requested_at) VALUES (?, ?) ON CONFLICT DO NOTHING", attemptId, now());
  });
  if (["waiting", "preparing"].includes(first.observed.standing)) {
    // Nobody has begun, so there is nobody to wait for. Somebody may just do so: then it goes on as below.
    const isGiven = await giveUpAttempt({ ...options, projectId, attemptId, by, apply: true }).then(({ status }) => status !== "refused", (error: unknown) => {
      if (error instanceof StudioError && error.code === "DIRTY_CONFLICT") return false;
      throw error;
    });
    if (isGiven) return answer(await look(), "stopped", true);
    first = await look();
  }

  const known = async () => {
    const { lease, commands, unnamedSince } = (await look()).record;
    return { processes: [...(lease?.process ? [lease.process] : []), ...commands], unnamedSince };
  };
  /** Until the attempt has ended and nothing of it is seen, or the time is over. `isTold`: the system has told all of it to end, so nothing may be left that could say so. */
  const settle = async (ms: number, isTold: boolean) => {
    const until = performance.now() + ms;
    for (;;) {
      const isOpen = await keptExecution.read(studioRoot, (handle) => isLive(attemptFor(handle, attemptId, projectId)));
      const isLast = performance.now() > until;
      if (!isOpen || isLast) {
        const seen = await look();
        if (isLast || !["running", "quarantined"].includes(seen.observed.standing)) return seen;
      } else if (isTold) {
        const seen = await look();
        if (seen.observed.processes.length === 0) return seen;
      }
      await delay(LOOK_MS);
    }
  };
  // A command can outlive its runner, and will not end because somebody wishes it.
  const hasRunner = first.observed.processes.some(({ pid, isCertain }) => isCertain && pid === first.record.lease?.process?.pid);
  let seen = hasRunner ? await settle(waitMs, false) : first;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (seen.observed.processes.length === 0) break;
    const { processes, unnamedSince } = await known();
    // Nobody was there any more to be told: what was seen before has ended by itself since.
    const isTold = await signalAttempt(attemptId, processes, signal, unnamedSince) > 0;
    seen = isTold ? await settle(graceMs, true) : await look();
    if (!isTold) break;
  }
  if (seen.observed.standing === "closed") return answer(seen, "stopped", true);
  if (seen.observed.standing !== "over") return answer(seen, "unconfirmed", true);
  await writeOver(studioRoot, seen.observed);
  return answer(await look(), "stopped", true);
}

