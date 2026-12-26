// Starts other programs: Git, what the system has for looking at processes, and
// the runner of an attempt (M4-ADR-0052).
// The only file of this area that does (M4-ADR-0049). No shell reads anything.

import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { StudioError } from "#protocol/errors.ts";

export interface ProgramOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs: number;
}
export interface ProgramResult {
  /** Null when it was killed, as after its time was over. */
  code: number | null;
  stdout: string;
  /** For local logs: it may hold paths. */
  stderr: string;
}

const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;

/** Runs a program to its end. What it ends with is for the caller to judge; that it is not there is an error. */
export function run(program: string, args: readonly string[], { cwd, env, input = "", timeoutMs }: ProgramOptions): Promise<ProgramResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, { cwd, env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true }, (error, stdout, stderr) => {
      // A text is the system's: the program did not start. That can also mean that the folder is not there.
      if (typeof error?.code === "string" && error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        reject(new StudioError("UNSUPPORTED_CAPABILITY", { capability: `program.${program}` }, { message: `The program ${program} could not be started, or the folder for it is not there.`, cause: error }));
      } else resolve({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, stdout, stderr });
    });
    child.stdin?.on("error", () => {}); // It ended before reading everything; its exit says why.
    child.stdin?.end(input);
  });
}

/**
 * Starts a program that goes on alone, in a process group of its own, when this
 * process ends. Gives the one line that it says on its descriptor 3; null when
 * it ended, or was silent for too long, without a word.
 */
export function startAlone(program: string, args: readonly string[], { cwd, env, timeoutMs }: Omit<ProgramOptions, "input">): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, env, detached: true, stdio: ["ignore", "ignore", "ignore", "pipe"] });
    const said = child.stdio[3] as Readable;
    const lines = createInterface({ input: said });
    let isAnswered = false;
    const answer = (line: string | null) => {
      if (isAnswered) return;
      isAnswered = true;
      clearTimeout(timer);
      lines.close();
      said.destroy();
      child.unref();
      resolve(line);
    };
    const timer = setTimeout(() => answer(null), timeoutMs);
    child.once("error", (cause) => { isAnswered = true; clearTimeout(timer); reject(new StudioError("UNSUPPORTED_CAPABILITY", { capability: "program.runner" }, { message: "The program that works on an attempt could not be started.", cause })); });
    lines.once("line", answer);
    said.on("error", () => {});
    // After the last line, when nobody holds the other end any more.
    lines.once("close", () => answer(null));
  });
}
