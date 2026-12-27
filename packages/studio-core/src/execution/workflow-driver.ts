// The one process that drives a workflow (M4-ADR-0066). It looks where the steps
// stand, does the first thing that can be done without a person, and looks again.
// When all that is left waits for a person it ends, so that nothing is held and
// no model is asked meanwhile. What it does is what a person could do by hand,
// by the same functions, and within what they agreed to at the start.
//
// It may be killed anywhere. Nothing of its own has to be cleaned up: a claim, a
// runner, a result and a receipt are each written down where they always are, so
// that the next one finds them.

import { setTimeout as delay } from "node:timers/promises";
import { type PublicError, toStudioError } from "#protocol/errors.ts";
import type { StudioId } from "#protocol/ids.ts";
import { LEASE_SECONDS } from "#execution/attempt-rules.ts";
import { attemptFor, now } from "#execution/attempt-records.ts";
import { claimTask, completeSteps, observe, writeOver } from "#execution/attempts.ts";
import { checkResult } from "#execution/checks.ts";
import { type ReadHandle, type WriteHandle, keptExecution } from "#execution/database.ts";
import { identityOf, isAlive } from "#execution/processes.ts";
import { decisionsOf, resultsOf } from "#execution/result-records.ts";
import { collectResult } from "#execution/results.ts";
import type { RunStart } from "#execution/runs.ts";
import type { StepOptions } from "#execution/steps.ts";
import { assertPerson, changedMeanwhile } from "#execution/tasks.ts";
import { type WorkflowRecord, drivenBy, leaveDriving, lookerIn, noteStarted, startedAttempts, takeDriving, workflowFor } from "#execution/workflow-records.ts";
import { type Halt, type HaltReason, type StepAction, type StepStanding, isDue, isSamePlace, keyOf } from "#execution/workflow-rules.ts";

/** In milliseconds. */
export const DRIVE_TIMING = {
  look: 1000,
  /** Looking at all processes takes much longer, so what goes on for long is looked at less often. */
  lookAround: 10_000,
  renew: LEASE_SECONDS * 1000 / 4,
  /** For how long the same thing is tried again when nothing has come of it, with longer and longer pauses. */
  patience: 60_000,
};

export interface DriveOptions extends StepOptions {
  workflowId: StudioId<"workflow">;
  /** Starts the runner of an attempt, with the host that the caller knows: `startRun`. */
  start(request: { projectId: StudioId<"project">; attemptId: StudioId<"attempt">; model: string }): Promise<Pick<RunStart, "status" | "why" | "error">>;
  /** Aborted when the process is told to end. */
  signal?: AbortSignal;
  onBegun?(): void;
  timing?: Partial<typeof DRIVE_TIMING>;
}
export interface DriveEnd {
  /**
   * `left`: nothing could be done any more without a person, or they have paused or cancelled it.
   * `driven`: another process drives it, or nobody can say.  `refused`: it is cancelled, or another process was just faster.
   * `late`: the database says that it is not this one's any more.  `ended`: it was told to end.
   */
  status: "left" | "driven" | "refused" | "late" | "ended";
}

/** What came of one action: `done` when the next look tells, `wait` when something else is at work, or why it cannot go on. `soon`: most likely it can in a moment, and only if not, that is why. */
type Came = "done" | "wait" | { failed: PublicError } | { soon: Omit<Halt, "action"> } | Omit<Halt, "action">;
const halted = (why: HaltReason, more: Partial<Halt> = {}): Omit<Halt, "action"> => ({ why, about: [], error: null, ...more });

export async function driveWorkflow({ studioRoot, store, workflowId, start, signal, onBegun, timing }: DriveOptions): Promise<DriveEnd> {
  // Before it takes the place of one that a person has started.
  assertPerson("human");
  const times = { ...DRIVE_TIMING, ...timing };
  const before = await keptExecution.read(studioRoot, (handle) => workflowFor(handle, workflowId, null).driver);
  if (before && await isAlive(before) !== false) return { status: "driven" };
  const own = await identityOf(process.pid);
  if (!await takeDriving(studioRoot, workflowId, before, own)) return { status: "refused" };
  onBegun?.();

  /** Ends what this process is just at: it is not its own any more, a person has cancelled it, or the process was told to end. */
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });
  const over = new AbortController();
  const woken = AbortSignal.any([over.signal, stopping.signal]);
  const pause = (ms: number) => delay(ms, undefined, { signal: woken }).catch(() => {});
  let renewedAt = performance.now();
  const watching = (async () => {
    while (!woken.aborted) {
      await pause(times.look);
      if (over.signal.aborted) return;
      // Busy, or the disk is full: whatever is at work will find out for itself.
      const record = await keptExecution.read(studioRoot, (handle) => ({ found: drivenBy(handle, workflowId, own) })).catch(() => null);
      if (record && (!record.found || record.found.cancelRequestedAt !== null)) stop();
      if (!record?.found || performance.now() - renewedAt < times.renew) continue;
      renewedAt = performance.now();
      await keptExecution.change(studioRoot, (handle) => { if (drivenBy(handle, workflowId, own)) handle.run("UPDATE workflows SET heard_at = ? WHERE workflow_id = ?", now(), workflowId); }).catch(() => {});
    }
  })();

  interface Seen { record: WorkflowRecord | null; steps: StepStanding[] }
  const mayGoOn = ({ pausedAt, cancelRequestedAt }: WorkflowRecord) => pausedAt === null && cancelRequestedAt === null;
  const seeIn = (handle: ReadHandle, started: Awaited<ReturnType<typeof startedAttempts>>): Seen => {
    const record = drivenBy(handle, workflowId, own);
    return { record, steps: record && mayGoOn(record) ? lookerIn(handle, started).lookAt(record).steps : [] };
  };
  /** What there is to do or to wait for. With nothing of either this process ends. */
  const isLeft = ({ steps }: Seen) => !steps.some(({ state }) => state === "eligible" || state === "running");

  /** The action before this one. As long as nothing comes of it, the same is chosen again. */
  let last = { key: "", count: 0, since: 0, waits: 0 };
  const act = async (record: WorkflowRecord, step: StepStanding, action: StepAction): Promise<void> => {
    const key = keyOf(action);
    const seen = last.key === key ? last : { key, count: 0, since: performance.now(), waits: 0 };
    const came = await perform(record, step, action).catch((reason: unknown): Came => {
      const error = toStudioError(reason);
      // Somebody was faster, or is just at it. The next look says how things stand.
      return error.code === "DIRTY_CONFLICT" || error.retryable ? { failed: error.toPublic() } : halted("error", { error: error.toPublic() });
    });
    if (stopping.signal.aborted) return;
    if (came === "wait") {
      last = { key, count: 0, since: performance.now(), waits: seen.waits + 1 };
      await pause(Math.min(times.lookAround, times.look * 2 ** seen.waits));
      return;
    }
    let halt: Omit<Halt, "action">;
    if (came === "done" || "failed" in came || "soon" in came) {
      last = { ...seen, count: seen.count + 1 };
      // The first time it has most likely led on. If the same comes again it has not.
      if (seen.count === 0) return;
      if (seen.count < 3 || performance.now() - seen.since < times.patience) {
        await pause(times.look * 2 ** Math.min(seen.count - 1, 4));
        return;
      }
      halt = came !== "done" && "soon" in came ? came.soon : { why: action.kind === "look" || action.kind === "collect" ? "unseen" : "noProgress", about: [], error: came === "done" ? null : came.failed };
    } else halt = came;
    last = { key: "", count: 0, since: 0, waits: 0 };
    await keptExecution.change(studioRoot, (handle) => {
      if (!drivenBy(handle, workflowId, own)) return;
      handle.run("INSERT INTO workflow_halts (workflow_id, step_id, content, halted_at) VALUES (?, ?, ?, ?) ON CONFLICT (workflow_id, step_id) DO UPDATE SET content = excluded.content, halted_at = excluded.halted_at", workflowId, step.stepId, JSON.stringify({ action: key, ...halt }), now());
    });
  };

  const perform = async ({ projectId, content }: WorkflowRecord, { taskId }: StepStanding, action: StepAction): Promise<Came> => {
    const { revision, after } = content.tasks.find((task) => task.taskId === taskId)!;
    const person = { studioRoot, projectId, by: "human" as const, apply: true };
    if (action.kind === "claim") {
      const { why, others, basis } = await claimTask({
        ...person, store, taskId, revision,
        onClaim: (handle: WriteHandle, attemptId) => {
          const mine = drivenBy(handle, workflowId, own);
          // Looking at the repository takes its time. A person may have made an attempt of their own, and then this one is not what was decided on.
          const last = handle.get<{ attempt_id: string }>("SELECT attempt_id FROM attempts WHERE task_id = ? AND number > ? AND attempt_id <> ? ORDER BY number DESC LIMIT 1", taskId, after, attemptId);
          if (!mine || !mayGoOn(mine) || !isSamePlace(action.place, last?.attempt_id)) throw changedMeanwhile();
          handle.run("INSERT INTO workflow_attempts (attempt_id, workflow_id, claimed_as) VALUES (?, ?, ?)", attemptId, workflowId, action.as);
        },
      });
      const about = others.map((attemptId) => ({ attemptId, commit: null }));
      if (why === "writer") {
        // Somebody works there, and will be done some time. One that nobody has begun may be about to be, or left lying.
        const isBusy = await keptExecution.read(studioRoot, (handle) => others.some((other) => handle.get("SELECT 1 FROM leases WHERE attempt_id = ? AND expires_at > ?", other, now()) !== undefined));
        return isBusy ? "wait" : { soon: halted("place", { about }) };
      }
      if (why === "unknownTree") return halted("unknownTree", { about });
      if (why === "unmerged") {
        const missing = basis!.standsOn!.filter(({ isIn }) => !isIn);
        const accepted = await keptExecution.read(studioRoot, (handle) => missing.map(({ taskId: on, commit }) => ({ attemptId: decisionsOf(handle, on).findLast(({ decision }) => decision === "accepted")!.attemptId, commit })));
        return halted("unmerged", { about: accepted! });
      }
      return "done";
    }
    const { attemptId } = action;
    const look = async (): Promise<Came> => {
      const record = await keptExecution.read(studioRoot, (handle) => attemptFor(handle, attemptId, projectId));
      const [seen] = await observe([record!]);
      if (seen.standing === "over") await writeOver(studioRoot, seen);
      return seen.standing === "running" ? "wait" : "done";
    };
    if (action.kind === "look") return look();
    if (action.kind === "prepare") {
      await completeSteps({ studioRoot, store }, attemptId);
      return "done";
    }
    if (action.kind === "start") {
      await noteStarted(studioRoot, { workflowId, taskId, attemptId });
      const { why, error } = await start({ projectId, attemptId, model: content.model });
      if (why === "model" || why === "credentials") return halted(why);
      // One that somebody has begun, although this database does not know it.
      return why === "attempt" ? look() : error ? { failed: error } : "done";
    }
    if (action.kind === "collect") {
      const { why } = await collectResult({ ...person, attemptId });
      return why === null ? "done" : why === "notOver" ? look() : halted(why);
    }
    const digest = await keptExecution.read(studioRoot, (handle) => resultsOf(handle, attemptId).at(-1)?.digest);
    // One after the other, so that a pause, or another revision, counts for the next.
    const { why } = await checkResult({ ...person, attemptId, digest: digest!, revision, criteria: [action.criterionId], signal: stopping.signal });
    return why === null ? "done" : why === "notOver" ? look() : halted(why);
  };

  const drive = async (): Promise<DriveEnd["status"]> => {
    for (let busySince: number | null = null; ;) {
      if (signal?.aborted) return "ended";
      const started = await startedAttempts(studioRoot);
      const seen = await keptExecution.read(studioRoot, (handle) => seeIn(handle, started)).catch((error: unknown) => {
        busySince ??= performance.now();
        if (!toStudioError(error).retryable || performance.now() - busySince > times.patience) throw error;
        return "busy" as const;
      });
      if (seen === "busy") {
        await delay(times.look);
        continue;
      }
      busySince = null;
      // Also when it was told while it looked: that must not pass for another one's.
      if (signal?.aborted) return "ended";
      // The database was another one in between, whatever it says now.
      if (!seen?.record || (stopping.signal.aborted && mayGoOn(seen.record))) return "late";
      if (isLeft(seen)) {
        // A person may have done something since, and counts on this process.
        const isGone = await keptExecution.change(studioRoot, (handle) => {
          const again = seeIn(handle, started);
          if (again.record && !isLeft(again)) return false;
          if (again.record) leaveDriving(handle, workflowId);
          return true;
        });
        if (isGone) return "left";
        continue;
      }
      // What is there already comes before what costs something.
      const ready = seen.steps.filter(({ action, state, notBefore }) => action && state === "eligible" && isDue(notBefore, Date.now()));
      const step = ready.find(({ action }) => action!.kind !== "claim") ?? ready[0] ?? seen.steps.find(({ action, state }) => action && state === "running");
      if (step) await act(seen.record, step, step.action!);
      else await pause(times.look);
    }
  };
  try {
    return { status: await drive() };
  } finally {
    over.abort();
    await watching;
    signal?.removeEventListener("abort", stop);
    // Whoever is told to end, or fails, leaves it to the next one.
    await keptExecution.change(studioRoot, (handle) => { if (drivenBy(handle, workflowId, own)) leaveDriving(handle, workflowId); }).catch(() => {});
  }
}
