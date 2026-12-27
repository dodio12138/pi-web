import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import type { PublicError } from "@/packages/studio-core/src/protocol/errors";
import type { BackupProgress, BackupRequest } from "./studio-backup";
import type { DoctorRequest } from "./studio-doctor";
import type { KeepRequest } from "./studio-keep";
import type { CountRequest, TaskRequest } from "./studio-tasks-child";
import type { SetRequest } from "./studio-workflow";
import { StudioRequestError, studioErrorStatus } from "./studio-http";

// Talks to lib/studio-tasks-child.ts (fork only, M4-ADR-0068), which does all
// work on Studio's tasks: this process must not open their database. One such
// process is kept as long as somebody asks, because loading its code takes
// longer than anything that it is asked for.

export const TASK_LIMITS = { idleMs: 60_000, readMs: 60_000 };

/** A build has it as one file, and the published package nothing else (next.config.ts). */
const program = () => join(process.cwd(), ...(process.env.NODE_ENV === "production" ? [".next", "server", "studio-tasks.js"] : ["lib", "studio-tasks-child.ts"]));

interface Waiting { resolve(text: string): void; reject(error: Error): void }
interface Running { child: ChildProcess; file: string; waiting: Map<number, Waiting>; working: number; idle: NodeJS.Timeout | null; onProgress?: (progress: BackupProgress) => void }
/** Survives the reloading of this file while developing. */
const held = globalThis as { __piWebStudioTasks?: { running: Running | null; count: number } };
const kept = held.__piWebStudioTasks ??= { running: null, count: 0 };
const MAX_ERROR_TEXT = 8192;

/** What Pi Web's server alone was started with is not for the runners of an agent: neither its password nor how Next.js runs. */
const isOwn = (name: string) => /^(PI_WEB_|_*NEXT_|TURBOPACK|NODE_ENV$|PORT$)/.test(name);

/** Whether it had done what it was asked for is told by asking again with the same ID. */
const noAnswer = () => new StudioRequestError(503, "CANCELLED", "Studio's process ended before it had answered.", { reason: "requested" });

function start(file: string): Running {
  // The rest is for the runners: where Pi's settings are, keys, proxies, and PATH.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !isOwn(name))) as NodeJS.ProcessEnv;
  const child = spawn(process.execPath, ["--no-warnings", file], { env, windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const running: Running = { child, file, waiting: new Map(), working: 0, idle: null };
  const end = (error: Error) => {
    if (kept.running === running) kept.running = null;
    if (running.idle) clearTimeout(running.idle);
    for (const { reject } of running.waiting.values()) reject(error);
    running.waiting.clear();
  };
  child.on("message", (message: { id: number; code: number; text: string } | { working: number } | { progress: BackupProgress }) => {
    if ("progress" in message) return running.onProgress?.(message.progress);
    if ("working" in message) running.working = message.working;
    else {
      const waiting = running.waiting.get(message.id);
      running.waiting.delete(message.id);
      if (message.code === 0) waiting?.resolve(message.text);
      else {
        const error = JSON.parse(message.text) as PublicError;
        waiting?.reject(new StudioRequestError(studioErrorStatus(error), error.code, error.message, { ...error.details }));
      }
    }
    rest(running);
  });
  // Without any pipes, as when too many files are open, it did not start, and says so below.
  child.stderr?.setEncoding("utf8").on("data", (text: string) => { console.error("[studio]", text.slice(0, MAX_ERROR_TEXT).trimEnd()); });
  child.once("error", (cause) => end(new Error("Studio's process did not start", { cause })));
  child.once("exit", () => end(noAnswer()));
  // It is no reason for this process to stay.
  child.unref();
  child.channel?.unref();
  return running;
}

/** Lets it go when nobody has asked for a while. */
function rest(running: Running): void {
  if (running.idle) clearTimeout(running.idle);
  running.idle = null;
  if (running.waiting.size > 0 || running.working > 0) return;
  running.idle = setTimeout(() => {
    if (kept.running === running) kept.running = null;
    if (running.child.connected) running.child.disconnect();
  }, TASK_LIMITS.idleMs);
  running.idle.unref();
}

/** Sends one request, and gives the answer as the JSON it is. `waitMs`: how long somebody waits for it, or null. */
function send(running: Running, request: TaskRequest | KeepRequest | SetRequest | CountRequest | StudioJob, waitMs: number | null, signal?: AbortSignal): Promise<string> {
  const id = kept.count += 1;
  return new Promise<string>((resolve, reject) => {
    const timer = waitMs === null ? null : setTimeout(() => {
      running.waiting.delete(id);
      reject(new StudioRequestError(503, "CANCELLED", "Studio took too long.", { reason: "timeout" }));
      if (running.waiting.size === 0 && running.working === 0) running.child.kill("SIGKILL");
    }, waitMs);
    const done = <T>(settle: (value: T) => void) => (value: T) => { if (timer) clearTimeout(timer); settle(value); };
    if (running.idle) clearTimeout(running.idle);
    running.waiting.set(id, { resolve: done(resolve), reject: done(reject) });
    signal?.addEventListener("abort", () => { if (running.waiting.has(id) && running.child.connected) running.child.send({ cancel: id }, () => {}); }, { once: true });
    running.child.send({ id, request }, (error) => {
      if (!error) return;
      // It has just ended, and nobody has heard of that yet: the next one starts another.
      if (kept.running === running) kept.running = null;
      running.waiting.get(id)?.reject(noAnswer());
      running.waiting.delete(id);
    });
  });
}

/**
 * Does one request, and gives the answer as the JSON it is. What reads
 * whole folders takes as long as it takes, and stops when `signal` says that
 * nobody waits any more.
 */
export function askStudioTasks(request: TaskRequest | KeepRequest | SetRequest | CountRequest, file = program(), signal?: AbortSignal): Promise<string> {
  if (!kept.running?.child.connected || kept.running.file !== file) kept.running = start(file);
  // What a person has decided takes as long as it takes. A question that has no answer by then never gets one.
  return send(kept.running, request, "request" in request || "keep" in request || ("set" in request && request.set.action === "publish") ? null : TASK_LIMITS.readMs, signal);
}

/** One long piece of work, with a process for itself. */
export type StudioJob = BackupRequest | DoctorRequest;
/**
 * The same program once more, for one long piece of work of its own
 * (M6-ADR-0077): it holds up no question, and goes on when Studio is switched
 * off or becomes another. `signal` stops it. It ends with this process.
 */
export function runStudioJob(request: StudioJob, onProgress: (progress: BackupProgress) => void, signal: AbortSignal, file = program()): Promise<string> {
  const running = start(file);
  running.onProgress = onProgress;
  return send(running, request, null, signal).finally(() => { if (running.child.connected) running.child.disconnect(); });
}

/** Studio was switched off, or is another one from now on. */
export function endStudioTasks(): void {
  const { running } = kept;
  kept.running = null;
  if (running?.child.connected) running.child.disconnect();
}
