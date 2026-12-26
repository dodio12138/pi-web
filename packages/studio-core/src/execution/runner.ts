// Working on an attempt (M4-ADR-0052, 0055): the one process that is let in, from
// the lease to the last word. It opens a session of the host behind the gate,
// writes down what happens before it goes on, keeps within the limits, and stops
// when a person asks, wherever they do so.
//
// It may be killed anywhere. Then nothing here cleans up, and the ledger says
// what was known until then; the rest is for reconciling and a person.

import { setTimeout as delay } from "node:timers/promises";
import { StudioError, toStudioError, type PublicError } from "#protocol/errors.ts";
import { createId, type StudioId } from "#protocol/ids.ts";
import type { HostEvent, RunSession, RequestEnd, RunHost } from "#protocol/run.ts";
import { LEASE_SECONDS, type RunOutcome, estimatedTokens, minutesOf } from "#execution/attempt-rules.ts";
import { type Report, endAttempt, renewLease, startAttempt } from "#execution/attempts.ts";
import { COMMAND_POLICY, COMMAND_POLICY_DIGEST, commandEnvironment } from "#execution/command-rules.ts";
import { type Commands, openCommands } from "#execution/commands.ts";
import { GATE_RULES } from "#execution/gate-rules.ts";
import { openGate } from "#execution/gate.ts";
import { signalAttempt } from "#execution/processes.ts";
import { NOT_SENT, beginRun, hearFor, linkSession, prepareRun, requestsOf, tellEvents } from "#execution/runs.ts";
import { type StepOptions } from "#execution/steps.ts";

/** In milliseconds. */
export const RUN_TIMING = {
  /** How often the runner looks whether it shall stop. */
  look: 1000,
  renew: LEASE_SECONDS * 1000 / 4,
  /** How long the host may take to stop. After that the process ends all the same. */
  abort: 10_000,
  /** How long ending a command, and looking what it left, may take. */
  command: 60_000,
  /** For how long the ledger may be out of reach before the run is stopped. */
  ledger: LEASE_SECONDS * 1000,
  minute: 60_000,
  /** For how long one question waits for a person. */
  answer: COMMAND_POLICY.waitHours * 3_600_000,
};

export interface RunnerOptions extends Report, StepOptions {
  host: RunHost;
  model: string;
  /** Aborted when the process is told to end. With the reason "crashed" when something went wrong in it that nobody caught. */
  signal?: AbortSignal;
  /** The run is written down, and its session is open. */
  onBegun?(runId: StudioId<"run">): void;
  timing?: Partial<typeof RUN_TIMING>;
}
export interface RunEnd {
  /** `late`: the attempt was, or is, somebody else's, and nothing was written. `unwritten`: it has ended, but that could not be written down. */
  status: "ended" | "late" | "unwritten";
  outcome: RunOutcome | null;
  reason: string | null;
  error?: PublicError;
}
interface Stop { outcome: RunOutcome; reason: string | null }

export async function runAttempt({ studioRoot, store, attemptId, fence, host, model, signal, onBegun, timing }: RunnerOptions): Promise<RunEnd> {
  const times = { ...RUN_TIMING, ...timing };
  const report: Report = { studioRoot, attemptId, fence };
  const started = await startAttempt(report);
  if (started.heard === "late") return { status: "late", outcome: null, reason: null };

  let stopped: Stop | null = null;
  let isLate = false;
  const stopping = new AbortController();
  const stop = (outcome: RunOutcome, reason: string | null) => {
    stopped ??= { outcome, reason };
    stopping.abort();
  };
  const onSignal = () => (signal?.reason === "crashed" ? stop("failed", "crashed") : stop("interrupted", "signal"));
  if (signal?.aborted) onSignal();
  signal?.addEventListener("abort", onSignal, { once: true });

  // What happened, in order, one transaction after the other. Once one is lost the rest is not written, and the run ends.
  const told: HostEvent[] = [];
  let writing: Promise<void> = Promise.resolve();
  const lost = (error: unknown) => { stop("failed", "ledger"); throw error; };
  const tell = (event: HostEvent): Promise<void> => {
    told.push(event);
    writing = writing.then(async () => {
      if (await tellEvents({ ...report, events: [event] }).catch(lost) === "late") { isLate = true; stop("interrupted", null); }
    });
    // Whoever needs to know waits for it; for the others, `stop` was called.
    writing.catch(() => {});
    return writing;
  };
  const tellNow = (key: string, type: string, payload: HostEvent["payload"]) => tell({ key, type, occurredAt: new Date().toISOString(), payload });

  // Time in which this process was at work, and in which it waited for a person. A computer that sleeps, or a clock that is put right, does not count.
  let [worked, waited, isWaiting] = [0, 0, false];
  let [lastTick, renewedAt, heardAt] = [performance.now(), performance.now(), performance.now()];
  const tick = () => {
    const time = performance.now();
    const passed = Math.min(time - lastTick, Math.max(10 * times.look, 10_000));
    if (isWaiting) waited += passed;
    else worked += passed;
    lastTick = time;
    return time;
  };
  let limits = { minutes: Infinity, tokens: Infinity };
  const look = async () => {
    const time = tick();
    if (worked >= limits.minutes * times.minute) stop("limit", "minutes");
    if (waited >= times.answer) stop("limit", "noAnswer");
    try {
      const heard = await hearFor(report);
      if (heard === "stop") stop("cancelled", null);
      if (heard === "goOn" && time - renewedAt >= times.renew) {
        await renewLease(report);
        renewedAt = time;
      }
      if (heard === "late") { isLate = true; stop("interrupted", null); }
      heardAt = time;
    } catch {
      // Busy, or the disk is full. A run of which nobody can write down anything does not go on for long.
      if (time - heardAt > times.ledger) stop("failed", "ledger");
    }
  };
  const [over, settling] = [new AbortController(), new AbortController()];
  const watching = (async () => {
    while (!over.signal.aborted) {
      await delay(times.look, undefined, { signal: over.signal }).catch(() => {});
      if (!over.signal.aborted) await look();
    }
  })();

  let spent = 0;
  let [requests, refusals] = [0, 0];
  /** Before every request, of whatever kind: written down first, so that one that was on its way is known after a crash. */
  const beforeRequest = async ({ bytes, isSummary }: { bytes: number; isSummary: boolean }) => {
    const estimate = estimatedTokens(bytes);
    if (spent + estimate > limits.tokens) stop("limit", "tokens");
    const refused = () => { if (stopping.signal.aborted) throw new Error("Studio has stopped this run, so nothing more is sent."); };
    refused();
    const key = `request-${requests += 1}`;
    await tellNow(key, "studio.run/requested", { isSummary });
    if (stopping.signal.aborted) void tellNow(`${key}-end`, "usage.reported", { tokens: 0, stopReason: NOT_SENT });
    refused();
    return ({ tokens, answerBytes, stopReason }: RequestEnd) => {
      spent += tokens ?? estimate + estimatedTokens(answerBytes);
      void tellNow(`${key}-end`, "usage.reported", { tokens, stopReason });
    };
  };

  const onWaiting = (isAsking: boolean) => { tick(); [isWaiting, waited] = [isAsking, 0]; };
  let session: RunSession | null = null;
  let commands: Commands | null = null;
  let end: Stop;
  let error: PublicError | undefined;
  try {
    const { folder, title, handoff, skills, task: { allowedChanges, criteria }, taskRevision, place, limits: given } = await prepareRun({ studioRoot, store, attemptId });
    limits = given;
    const runId = createId("run");
    const profile = { host: host.name, hostVersion: host.version, model, gate: GATE_RULES, policy: COMMAND_POLICY_DIGEST, policyVersion: COMMAND_POLICY.version, node: process.versions.node };
    if (await beginRun({ ...report, runId, profile, handoff }) === "late") isLate = true;
    else {
      const readable = skills.directories.map((directory) => directory.slice(directory.indexOf(".studio/resources/")));
      commands = openCommands({
        report, place, taskRevision, criteria, environment: commandEnvironment(process.env, started.env), signal: stopping.signal, lookMs: times.look,
        onWaiting, onRemaining: () => stop("failed", "processes"), onLost: () => stop("failed", "ledger"),
      });
      const gate = await openGate({
        folder, allowedChanges, readable, signal: stopping.signal, onCommand: commands.enter,
        onRefusal: ({ tool, rule }) => void tellNow(`refusal-${refusals += 1}`, "studio.run/refused", { tool, rule }),
      });
      session = await host.open({
        model, folder, title, link: { attemptId, runId }, instructions: handoff.instructions, skills: skills.directories, gate, beforeRequest, onEvent: (event) => void tell(event),
      });
      await linkSession({ ...report, session: { sessionId: session.sessionId, path: session.path } });
      onBegun?.(runId);
      await look();
    }
    const isStopped = new Promise<null>((resolve) => { if (stopping.signal.aborted) resolve(null); stopping.signal.addEventListener("abort", () => resolve(null)); });
    const done = stopping.signal.aborted || isLate ? null : await Promise.race([session!.prompt(handoff.text), isStopped]);
    end = stopped ?? { reason: null, outcome: "interrupted", ...done };
  } catch (reason) {
    end = stopped ?? { outcome: "failed", reason: session ? "host" : "start" };
    error = toStudioError(reason).toPublic();
  }
  if (stopping.signal.aborted && session) await Promise.race([session.abort().catch(() => {}), delay(times.abort)]);
  // No tool gets through any more, and what was started ends before anything is said about the end.
  stopping.abort();
  // A command is told to end, and what it left behind too. One that nobody can end does not hold this up for ever.
  if (commands) await Promise.race([commands.settled(), delay(times.command, undefined, { signal: settling.signal }).catch(() => {})]);
  settling.abort();
  try {
    session?.close();
  } catch {
    // What it still had to say is lost. That it has ended is not.
  }
  await signalAttempt(attemptId, [started.identity], "SIGKILL").catch(() => 0);
  over.abort();
  await watching;
  tick();
  signal?.removeEventListener("abort", onSignal);
  if (isLate) return { status: "late", outcome: null, reason: null };

  await writing.catch(() => { end = { outcome: "failed", reason: "ledger" }; });
  const { tokens, unknown } = requestsOf(told);
  const used = { minutes: minutesOf(worked * 60_000 / times.minute), tokens: unknown > 0 ? null : tokens };
  for (let tries = 0; ; tries += 1) {
    try {
      const heard = await endAttempt({ ...report, outcome: end.outcome, ...(end.reason ? { reason: end.reason } : {}), used });
      return { status: heard === "late" ? "late" : "ended", outcome: end.outcome, reason: end.reason, ...(error ? { error } : {}) };
    } catch (reason) {
      if (tries >= 10 || (reason instanceof StudioError && reason.code === "INTEGRITY_FAILED")) return { status: "unwritten", ...end, error: toStudioError(reason).toPublic() };
      await delay(times.look);
    }
  }
}
