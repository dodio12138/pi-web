import { spawn } from "node:child_process";
import { join } from "node:path";
import type { PublicError } from "@/packages/studio-core/src/protocol/errors";
import type { ContextRequest } from "./studio-context-child";
import { StudioRequestError, studioErrorStatus } from "./studio-http";

// Starts lib/studio-context-child.ts for one request (fork only, UI-ADR-0043).
// Never do that work in this process: a plan is seconds of computing, in which
// no page and no stream would get an answer.

export const CONTEXT_LIMITS = { timeoutMs: 60_000, maxOutputBytes: 64 * 1024 * 1024, atOnce: 2 };
const MAX_ERROR_TEXT = 8192;

/** A build has it as one file, and the published package nothing else (next.config.ts). */
const program = () => join(process.cwd(), ...(process.env.NODE_ENV === "production" ? [".next", "server", "studio-context.js"] : ["lib", "studio-context-child.ts"]));

const cancelled = (reason: "requested" | "timeout") => new StudioRequestError(503, "CANCELLED", reason === "timeout" ? "Studio took too long for this chat." : "The operation stopped before it finished.", { reason });

let running = 0;
const waiting: (() => void)[] = [];
/** A large chat takes more than a gigabyte for a moment, so not every page at once. */
async function inTurn<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  if (running >= CONTEXT_LIMITS.atOnce) await new Promise<void>((resolve) => waiting.push(resolve));
  else running += 1;
  try {
    if (signal?.aborted) throw cancelled("requested");
    return await work();
  } finally {
    // Its place goes to the next one, or is free.
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

/** Does one request, and gives the answer as the JSON it is. With `signal` it ends when the page goes away. */
export const runContext = (request: ContextRequest, signal?: AbortSignal, file = program()): Promise<string> => inTurn(signal, () => new Promise((resolve, reject) => {
  // Without what this process was started with: neither its secrets nor options such as --inspect are for the child.
  const env = Object.fromEntries(["SystemRoot", "TEMP", "TMP", "TMPDIR", "LD_LIBRARY_PATH"].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))) as NodeJS.ProcessEnv;
  const child = spawn(process.execPath, ["--no-warnings", file], { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const output: Buffer[] = [];
  let size = 0;
  let errorText = "";
  let failure: Error | null = null;

  const stop = (error: Error) => {
    failure ??= error;
    child.kill("SIGKILL");
  };
  const abort = () => stop(cancelled("requested"));
  const timer = setTimeout(() => stop(cancelled("timeout")), CONTEXT_LIMITS.timeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();

  child.once("error", (cause) => { failure ??= new Error("Studio's process did not start", { cause }); if (child.pid === undefined) end(null, null); });
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.byteLength;
    if (size > CONTEXT_LIMITS.maxOutputBytes) stop(new StudioRequestError(422, "BUDGET_EXCEEDED", "This chat is too large to show here.", { dimension: "context.answer" }));
    else output.push(chunk);
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { errorText = (errorText + text).slice(0, MAX_ERROR_TEXT); });
  child.stdin.on("error", () => {}); // It ended before it had read everything; its exit says why.
  child.once("close", end);
  child.stdin.end(JSON.stringify(request));

  function end(code: number | null, killedBy: NodeJS.Signals | null) {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (errorText) console.error("[studio]", errorText);
    if (failure) return reject(failure);
    const text = Buffer.concat(output).toString("utf8");
    if (code === 0) return resolve(text);
    if (code !== 3) return reject(new Error(`Studio's process ended with ${killedBy ?? code}`));
    const error = JSON.parse(text) as PublicError;
    reject(new StudioRequestError(studioErrorStatus(error), error.code, error.message, { ...error.details }));
  }
}));
