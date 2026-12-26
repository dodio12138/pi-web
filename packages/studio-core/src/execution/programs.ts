// Starts other programs: Git, and what the system has for looking at processes.
// The only file of this area that does (M4-ADR-0049). No shell reads anything.

import { execFile } from "node:child_process";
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
