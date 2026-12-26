// The commands of an agent, on the side of the runner (M4-ADR-0056, 0057): what
// is decided about one, the waiting for a person, starting it, ending it with
// all that it started, and looking at what it has left behind. Whatever goes
// wrong on the way is a no.
//
// This is no sandbox. A command has all the rights of the person, and what
// hides well enough is not found here.

import { setTimeout as delay } from "node:timers/promises";
import type { StudioId } from "#protocol/ids.ts";
import type { AgentCommand, CommandEnd } from "#protocol/run.ts";
import { holdsPrivateKey } from "#protocol/file-names.ts";
import type { Report } from "#execution/attempts.ts";
import { type Operation, type OperationFacts, argumentsOf, decide, operationDigest, operationOf } from "#execution/command-rules.ts";
import { type CommandPlace, Refusal } from "#execution/gate.ts";
import { changedNames, repositoryState } from "#execution/git.ts";
import { type OperationResult, type Wanted, allowedForRun, askForOperation, beginOperation, dropOperation, endOperation, hearAnswer, noteProcess } from "#execution/operations.ts";
import { type ProcessIdentity, identityOf, leftBy, lookAround } from "#execution/processes.ts";
import { type StartedCommand, startCommand } from "#execution/programs.ts";
import type { TreePlace } from "#execution/work-tree.ts";

/** How long a command may take to end after it was told to. */
const GRACE_MS = 2000;
const TRIES = 5;

export interface CommandsOptions extends Omit<OperationFacts, "directory" | "folder" | "attemptId" | "fence"> {
  report: Report;
  place: Pick<TreePlace, "repository" | "branch">;
  /** Aborted when the run is to stop. */
  signal: AbortSignal;
  /** How often to look for an answer, in milliseconds. */
  lookMs: number;
  /** Whether a person is waited for now. */
  onWaiting(isWaiting: boolean): void;
  /** Something is left that cannot be ended, so nothing more may happen in the work tree. */
  onRemaining(): void;
  /** What became of a command could not be written down. */
  onLost(): void;
}
export interface Commands {
  enter(command: AgentCommand, callId: string, locate: () => Promise<CommandPlace>): Promise<() => Promise<CommandEnd>>;
  /** Until the last one has ended and that is written down. */
  settled(): Promise<void>;
}

/** Ends what a command has left behind, and looks until nothing of it is seen. */
async function sweep(attemptId: string, command: ProcessIdentity): Promise<Pick<OperationResult, "left" | "remaining" | "others">> {
  const found = new Set<number>();
  let seen: ReturnType<typeof leftBy> | null = null;
  for (let tries = 0; tries < TRIES; tries += 1) {
    const machine = await lookAround();
    seen = machine && leftBy(machine, attemptId, { ...command, boot: machine.boot });
    if (seen?.left.length === 0) break;
    for (const { pid } of seen?.left ?? []) {
      found.add(pid);
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It has ended meanwhile, or belongs to somebody else. The next look says which.
      }
    }
    await delay(50);
  }
  return { left: found.size, remaining: seen && seen.left.length, others: seen?.others.length ?? 0 };
}

export interface WatchOptions {
  attemptId: string;
  timeoutSeconds: number;
  /** Aborted when it is to end. */
  signal: AbortSignal;
  /** Told which process it is, so that it can be found when nobody watches any more. */
  onProcess(process: ProcessIdentity): Promise<void>;
}
/** Stays with a command until it and all that it started have ended: by itself, because its time is over, or because it is stopped. */
export async function watchCommand(child: StartedCommand, { attemptId, timeoutSeconds, signal, onProcess }: WatchOptions): Promise<Omit<OperationResult, "repository"> & { output: string }> {
  const startedAt = performance.now();
  // One that is over already is known by its number and the time.
  const unnamed = (): ProcessIdentity => ({ boot: "", pid: child.pid!, startedAt: new Date().toUTCString().replace(" GMT", "") });
  const known = child.pid === null ? null : identityOf(child.pid).catch(unnamed);
  const noted = known?.then((process) => (process.boot === "" ? undefined : onProcess(process)));
  noted?.catch(() => {});
  const over = new AbortController();
  const until = <T>(ms: number | null, value: T) => new Promise<T>((resolve) => {
    if (ms === null) {
      if (signal.aborted) resolve(value);
      signal.addEventListener("abort", () => resolve(value), { signal: over.signal });
    } else delay(ms, undefined, { signal: over.signal }).then(() => resolve(value), () => {});
  });
  const why = await Promise.race([child.ended.then(() => "itself" as const), until(timeoutSeconds * 1000, "time" as const), until(null, "stopped" as const)]);
  if (why !== "itself") {
    child.signalGroup("SIGTERM");
    await Promise.race([child.ended, until(GRACE_MS, null)]);
    child.signalGroup("SIGKILL");
  }
  over.abort();
  const { exitCode, signal: endedWith, isStarted } = await child.ended;
  const milliseconds = Math.round(performance.now() - startedAt);
  const found = known === null ? { left: 0, remaining: 0, others: 0 } : await sweep(attemptId, await known);
  const { text, bytes } = await child.close();
  await noted?.catch(() => {});
  return { exitCode, signal: endedWith, endedBy: isStarted ? why : "notStarted", milliseconds, outputBytes: bytes, ...found, output: holdsPrivateKey(Buffer.from(text)) ? "[The output holds a private key, so it is not shown.]" : text };
}

export function openCommands({ report, place, signal, lookMs, onWaiting, onRemaining, onLost, ...facts }: CommandsOptions): Commands {
  const { attemptId, fence } = report;

  /** One after the other, so that a person has one question at a time. */
  let last: Promise<unknown> = Promise.resolve();
  let settled: Promise<unknown> = Promise.resolve();

  /** Waits until somebody has answered, or the run is stopped. Fails unless it was a yes. */
  async function ask(wanted: Wanted): Promise<{ operationId: StudioId<"operation">; note: string | null }> {
    const operationId = await askForOperation({ ...report, wanted });
    if (operationId === null) throw new Refusal("gate.closed");
    onWaiting(true);
    try {
      while (!signal.aborted) {
        // A database that is busy has not answered. The runner stops by itself when that goes on for long.
        const heard = await hearAnswer(report, operationId).catch(() => undefined);
        if (heard === null) throw new Refusal("gate.closed");
        if (heard?.state === "approved") return { operationId, note: heard.note };
        if (heard?.state === "denied") throw new Refusal("command.denied", undefined, heard.note);
        if (heard && heard.state !== "waiting") throw new Refusal("command.changed");
        await delay(lookMs, undefined, { signal }).catch(() => {});
      }
    } finally {
      onWaiting(false);
    }
    await dropOperation({ ...report, operationId });
    throw new Refusal("gate.closed");
  }

  async function carryOut(wanted: Wanted, asked: Awaited<ReturnType<typeof ask>> | null, allowedBy: StudioId<"operation"> | null, locate: () => Promise<CommandPlace>): Promise<CommandEnd> {
    const dropped = async (rule: "gate.closed" | "command.changed", operationId = asked?.operationId) => {
      if (operationId) await dropOperation({ ...report, operationId });
      return new Refusal(rule);
    };
    // It may have waited for hours. A folder that leads elsewhere by now is another command.
    const again = await locate().catch(() => null);
    if (again?.path !== wanted.operation.directory || again.absolute !== wanted.operation.folder) throw await dropped("command.changed");
    const before = await repositoryState(place.repository, place.branch);
    if (signal.aborted) throw await dropped("gate.closed");
    const begun = await beginOperation({ ...report, wanted, asked: asked?.operationId ?? null, allowedBy });
    if (!begun) throw await dropped("command.changed");
    const { operationId, operation } = begun;
    if (signal.aborted) throw await dropped("gate.closed", operationId);

    const child = startCommand(argumentsOf(operation), { cwd: operation.folder, env: operation.environment as unknown as NodeJS.ProcessEnv });
    try {
      return await attend(child, operationId, operation, before, asked?.note ?? null);
    } catch (error) {
      child.signalGroup("SIGKILL");
      onLost();
      throw error;
    }
  }

  /** From its start to the last word about it. */
  async function attend(child: StartedCommand, operationId: StudioId<"operation">, operation: Operation, before: Awaited<ReturnType<typeof repositoryState>>, note: string | null): Promise<CommandEnd> {
    const { output, ...end } = await watchCommand(child, { attemptId, timeoutSeconds: operation.timeoutSeconds, signal, onProcess: (process) => noteProcess({ ...report, operationId, process }) });
    const { exitCode, signal: endedWith, endedBy, left, remaining } = end;
    if (remaining !== 0) onRemaining();
    const repository = changedNames(before, await repositoryState(place.repository, place.branch));
    await endOperation({ ...report, operationId, result: { ...end, repository } });
    return {
      exitCode,
      output,
      notes: [
        ...(endedBy === "notStarted" ? ["It could not be started: there is no such program, or it cannot be run."] : []),
        ...(endedBy === "time" ? [`It was ended after ${operation.timeoutSeconds} seconds, because its time was over.`] : []), ...(endedBy === "stopped" ? ["It was ended, because the run is being stopped."] : []),
        ...(endedBy === "itself" && endedWith ? [`It was ended by the signal ${endedWith}.`] : []),
        ...(left > 0 ? ["It left something running, which was ended: nothing goes on after its command."] : []),
        ...(note ? [`The person who allowed this says: ${note}`] : []),
      ],
    };
  }

  return {
    enter(command, callId, locate) {
      const entered = last.then(async () => {
        if (signal.aborted) throw new Refusal("gate.closed");
        const { path: directory, absolute: folder } = await locate();
        const operation = operationOf(command, { ...facts, directory, folder, attemptId, fence });
        const allowed = await allowedForRun(report);
        const { decision, rule, marks } = decide(operation, { criteria: facts.criteria, allowed: new Set(allowed.keys()) });
        if (decision === "refuse") throw new Refusal("command.unreadable");
        const digest = operationDigest(operation);
        const wanted: Wanted = { operation, digest, rule, marks, callId };
        const asked = decision === "allow" ? null : await ask(wanted);
        let isUsed = false;
        return (): Promise<CommandEnd> => {
          if (isUsed) return Promise.reject(new Refusal("gate.closed"));
          isUsed = true;
          const done = carryOut(wanted, asked, rule === "allowedForRun" ? allowed.get(digest) ?? null : null, locate);
          settled = done.catch(() => {});
          return done;
        };
      });
      last = entered.catch(() => {});
      return entered;
    },
    settled: async () => { await last; await settled; },
  };
}
