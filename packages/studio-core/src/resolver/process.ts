// Runs the solver as a separate program. The only file here that touches the
// system, and the only one that must change to host the solver another way.

import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { decodeSolverAnswer, type SolverAnswer, type SolverRequest } from "#resolver/wire.ts";
import type { SolverFailure } from "#resolver/types.ts";

export type SolverReply =
  | { answer: SolverAnswer }
  /** `cause` is for local logs: it may hold a path or the program's own words. */
  | { failure: SolverFailure; found?: number; cause?: unknown };

/** The replaceable part: anything that answers a SolverRequest. It must not throw. */
export interface SolverPort {
  solve(request: SolverRequest, options?: { signal?: AbortSignal }): Promise<SolverReply>;
}

export interface ProcessSolverOptions {
  /** Absolute path of the program. It is started directly, never through a shell or PATH. */
  command: string;
  timeoutMs?: number;
  maxInputBytes?: number;
  maxOutputBytes?: number;
}

const MEBIBYTE = 1024 * 1024;
const MAX_ERROR_TEXT = 4096;

export function processSolver({ command, timeoutMs = 30_000, maxInputBytes = 64 * MEBIBYTE, maxOutputBytes = 16 * MEBIBYTE }: ProcessSolverOptions): SolverPort {
  if (!isAbsolute(command)) throw new TypeError("The solver's path must be absolute");
  return {
    solve: (request, { signal } = {}) => new Promise((resolve) => {
      if (signal?.aborted) return resolve({ failure: "aborted" });
      const input = Buffer.from(JSON.stringify(request), "utf8");
      if (input.byteLength > maxInputBytes) return resolve({ failure: "inputTooLarge" });

      // It needs no environment; Windows cannot start a program without SystemRoot.
      const { SystemRoot } = process.env;
      const env = (SystemRoot === undefined ? {} : { SystemRoot }) as NodeJS.ProcessEnv;
      let child: ReturnType<typeof start>;
      const start = () => spawn(command, [], { shell: false, windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"] });
      try {
        child = start();
      } catch (cause) {
        return resolve({ failure: "missing", cause });
      }
      const output: Buffer[] = [];
      let size = 0;
      let errorText = "";

      const finish = (reply: SolverReply) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(reply); // Only the first call counts.
      };
      const stop = (failure: SolverFailure) => {
        child.kill("SIGKILL");
        // Something it started may still hold the pipes; do not wait for that.
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ failure });
      };
      const abort = () => stop("aborted");
      const timer = setTimeout(() => stop("timeout"), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });

      child.once("error", (cause) => finish({ failure: "missing", cause }));
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > maxOutputBytes) stop("outputTooLarge");
        else output.push(chunk);
      });
      child.stderr.setEncoding("utf8").on("data", (text: string) => { errorText = (errorText + text).slice(0, MAX_ERROR_TEXT); });
      child.stdin.on("error", () => {}); // It ended before reading everything; its exit says why.
      child.once("close", (code, killedBy) => {
        if (code !== 0) return finish({ failure: "crashed", cause: { code, killedBy, errorText } });
        const decoded = decodeSolverAnswer(Buffer.concat(output), request);
        finish(decoded.ok ? { answer: decoded.answer } : { failure: decoded.failure, found: decoded.found, cause: decoded.cause });
      });
      child.stdin.end(input);
    }),
  };
}
