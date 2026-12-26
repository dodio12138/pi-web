// Starts other programs: Git, what the system has for looking at processes, the
// runner of an attempt (M4-ADR-0052) and the commands of its agent (M4-ADR-0057).
// The only file of this area that does (M4-ADR-0049). No shell reads anything,
// unless a command says so itself.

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

/** Without the folders of PATH that depend on where one stands: in an agent's folder, a program of its own could be there. */
export const absoluteOnly = (path: string) => path.split(":").filter((folder) => folder.startsWith("/")).join(":");
const withoutTraps = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => (env.PATH === undefined ? env : { ...env, PATH: absoluteOnly(env.PATH) });

/** Runs a program to its end. What it ends with is for the caller to judge; that it is not there is an error. */
export function run(program: string, args: readonly string[], { cwd, env, input = "", timeoutMs }: ProgramOptions): Promise<ProgramResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, { cwd, env: withoutTraps(env), timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true }, (error, stdout, stderr) => {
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

/** What is kept of an output: its beginning, and more of its end, where errors stand. */
const [HEAD_BYTES, TAIL_BYTES] = [8 * 1024, 40 * 1024];
export interface StartedCommand {
  /** Null when it could not be started. */
  pid: number | null;
  /** Its own end. What it started may go on, and hold the output open. */
  ended: Promise<{ exitCode: number | null; signal: string | null; isStarted: boolean }>;
  /** Tells it and all of its group. */
  signalGroup(signal: "SIGTERM" | "SIGKILL"): void;
  /** What it printed until now. Nothing is heard any more after that. */
  close(): Promise<{ text: string; bytes: number }>;
}
/** Starts a command of an agent in a process group and a session of its own, so without a terminal, and with nothing to read. */
export function startCommand([program, ...args]: readonly string[], { cwd, env }: Pick<ProgramOptions, "cwd" | "env">): StartedCommand {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(program, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    // Its arguments do not fit, or the like.
    return { pid: null, ended: Promise.resolve({ exitCode: null, signal: null, isStarted: false }), signalGroup() {}, close: () => Promise.resolve({ text: "", bytes: 0 }) };
  }
  let [head, tail, bytes] = [Buffer.alloc(0), Buffer.alloc(0), 0];
  const hear = (chunk: Buffer) => {
    bytes += chunk.byteLength;
    const room = HEAD_BYTES - head.byteLength;
    if (room > 0) head = Buffer.concat([head, chunk.subarray(0, room)]);
    if (chunk.byteLength > room) tail = Buffer.concat([tail, chunk.subarray(Math.max(0, room))]).subarray(-TAIL_BYTES);
  };
  for (const stream of [child.stdout, child.stderr]) {
    stream!.on("data", hear);
    stream!.on("error", () => {});
  }
  const closed = new Promise<void>((resolve) => { child.once("close", () => resolve()); });
  const ended = new Promise<Awaited<StartedCommand["ended"]>>((resolve) => {
    child.once("error", () => { if (child.pid === undefined) resolve({ exitCode: null, signal: null, isStarted: false }); });
    child.once("exit", (exitCode, signal) => resolve({ exitCode, signal, isStarted: true }));
  });
  return {
    pid: child.pid ?? null,
    ended,
    signalGroup(signal) {
      // Its PID is its group's. Of one that has ended, the number can belong to somebody else.
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // Nobody is left, or somebody with other rights.
      }
    },
    async close() {
      // What is in the pipes already. Whoever still holds them does not hold this up.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([closed, new Promise<void>((resolve) => { timer = setTimeout(resolve, 1000); })]);
      clearTimeout(timer);
      for (const stream of [child.stdout, child.stderr]) stream!.destroy();
      const left = bytes - head.byteLength - tail.byteLength;
      const text = left > 0 ? `${head.toString("utf8")}\n[… ${left} bytes left out …]\n${tail.toString("utf8")}` : Buffer.concat([head, tail]).toString("utf8");
      return { text, bytes };
    },
  };
}
