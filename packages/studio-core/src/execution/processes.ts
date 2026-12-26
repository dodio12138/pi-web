// Which processes there are, and which of them have to do with an attempt
// (M4-ADR-0051). A PID alone names nobody, because it is used again: a process is
// known by the start of the system it runs on, its PID and when it began.
//
// Not everything can be seen. A process that left its group, hides what it was
// started with and works in another folder looks like any other.

import { readFile, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { StudioError } from "#protocol/errors.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { run } from "#execution/programs.ts";

/** Whoever works on an attempt gives this variable, with the attempt's ID, to every process it starts. */
export const ATTEMPT_VARIABLE = "STUDIO_ATTEMPT";

export const ProcessIdentitySchema = strictObject({
  /** Another one after each start of the system. */
  boot: Type.String({ minLength: 1, maxLength: 64 }),
  pid: Type.Integer({ minimum: 1 }),
  /** As the system says it. Only compared, so no clock counts. */
  startedAt: Type.String({ minLength: 1, maxLength: 64 }),
});
export type ProcessIdentity = Static<typeof ProcessIdentitySchema>;

export interface SeenProcess {
  pid: number;
  parent: number;
  group: number;
  startedAt: string;
  /** Its program, arguments and, as far as the system shows it, its environment. May hold secrets, so it goes nowhere. */
  text: string;
  /** The folder it works in, if that can be seen. */
  folder: string | null;
}
export interface Machine {
  boot: string;
  processes: SeenProcess[];
}

const TIMEOUT_MS = 20_000;
/** In one language and one time zone, or the same start would read otherwise. In no folder of the caller's. */
const system = async (program: string, args: string[]) => run(program, args, { cwd: "/", env: { PATH: `${process.env.PATH ?? ""}:/bin:/usr/bin:/usr/sbin:/sbin`, LC_ALL: "C", TZ: "UTC" } as unknown as NodeJS.ProcessEnv, timeoutMs: TIMEOUT_MS });

/** One that has ended, but whose parent has not asked for it yet, does nothing any more. */
const isOver = (state: string) => /^[ZX]/.test(state);

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.*)$/;
/** What `ps` printed: a line that is none is the rest of a text with line breaks. */
export function readPs(output: string, folders: ReadonlyMap<number, string>): SeenProcess[] {
  const found: (SeenProcess & { state: string })[] = [];
  for (const line of output.split("\n")) {
    const match = PS_LINE.exec(line);
    if (!match) {
      const last = found.at(-1);
      if (last) last.text += `\n${line}`;
      continue;
    }
    const [pid, parent, group] = match.slice(1, 4).map(Number);
    found.push({ pid, parent, group, state: match[4], startedAt: match[5].replace(/\s+/g, " "), text: match[6], folder: folders.get(pid) ?? null });
  }
  return found.filter(({ state }) => !isOver(state));
}

/** What `lsof -Fpn` printed about working folders. */
export function readFolders(output: string): Map<number, string> {
  const folders = new Map<number, string>();
  let pid = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n")) folders.set(pid, line.slice(1));
  }
  return folders;
}

async function onMac(withFolders: boolean, only?: number): Promise<Machine | null> {
  const [boot, list, open] = await Promise.all([
    system("sysctl", ["-n", "kern.bootsessionuuid"]), system("ps", [...(only === undefined ? ["-axEww"] : ["-Eww", "-p", String(only)]), "-o", "pid=,ppid=,pgid=,stat=,lstart=,command="]),
    // It ends with 1 when there is one that it may not look at.
    withFolders ? system("lsof", ["-w", "-a", "-d", "cwd", "-u", String(process.getuid!()), "-Fpn"]) : null,
  ]);
  if (boot.code !== 0 || boot.stdout.trim() === "" || list.code !== 0 || (open && (open.code === null || open.stdout === ""))) return null;
  return { boot: boot.stdout.trim(), processes: readPs(list.stdout, readFolders(open?.stdout ?? "")) };
}

/** The start in ticks since the system's own: unlike what `ps` makes of it there, no change of the clock moves it. */
export async function onLinux(proc = "/proc", only?: number): Promise<Machine | null> {
  const boot = (await readFile(join(proc, "sys/kernel/random/boot_id"), "utf8")).trim();
  const processes: SeenProcess[] = [];
  for (const name of only === undefined ? await readdir(proc) : [String(only)]) {
    if (!/^\d+$/.test(name)) continue;
    const text = (file: string) => readFile(join(proc, name, file), "utf8").then((content) => content.replaceAll("\0", " "), () => "");
    const stat = await text("stat");
    // The name in brackets may hold anything, brackets too.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (stat === "" || isOver(fields[0])) continue;
    processes.push({
      pid: Number(name), parent: Number(fields[1]), group: Number(fields[2]), startedAt: fields[19], text: `${await text("cmdline")} ${await text("environ")}`,
      folder: await readlink(join(proc, name, "cwd")).catch(() => null),
    });
  }
  return boot === "" || processes.length === 0 ? null : { boot, processes };
}

/** All processes of this machine now, or null when the system does not say. In which folder each works takes most of the time. `only`: just the one with this PID. */
export async function lookAround({ withFolders = true, only }: { withFolders?: boolean; only?: number } = {}): Promise<Machine | null> {
  try {
    return await (process.platform === "darwin" ? onMac(withFolders, only) : process.platform === "linux" ? onLinux("/proc", only) : null);
  } catch {
    return null;
  }
}

export async function identityOf(pid: number): Promise<ProcessIdentity> {
  const machine = await lookAround({ withFolders: false, only: pid });
  const found = machine?.processes.find((seen) => seen.pid === pid);
  if (!machine || !found) throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "process.identity" }, { message: "This system does not say enough about the process to know it again later, so it cannot begin." });
  return { boot: machine.boot, pid, startedAt: found.startedAt };
}

const isSame = ({ pid, startedAt }: SeenProcess, known: ProcessIdentity) => pid === known.pid && startedAt === known.startedAt;

/** Whether this very process runs now. Null when the system does not say. */
export async function isAlive(known: ProcessIdentity): Promise<boolean | null> {
  const machine = await lookAround({ withFolders: false });
  return machine && machine.boot === known.boot && machine.processes.some((seen) => isSame(seen, known));
}

/** This process and all that led to it: whoever asks about an attempt names it, and may stand in its folder. But what the attempt itself started is of it, also when it asks. */
function callers(processes: readonly SeenProcess[]): Set<number> {
  const parents = new Map(processes.map(({ pid, parent }) => [pid, parent]));
  const found = new Set<number>();
  for (let pid: number | undefined = process.pid; pid !== undefined && !found.has(pid); pid = parents.get(pid)) found.add(pid);
  return found;
}

export interface Sighting {
  /** Of the known processes, those that run. */
  running: SeenProcess[];
  /** Others that are of their group, name the attempt, or work in its folder. Some may be a person's own. */
  traces: SeenProcess[];
}
export function sightingOf({ boot, processes }: Machine, attemptId: string, known: readonly ProcessIdentity[]): Sighting {
  const here = known.filter((one) => one.boot === boot);
  const running = processes.filter((seen) => here.some((one) => isSame(seen, one)));
  // A PID is not given out again while its group has members: if another process has it now, the group is gone.
  const groups = here.filter((one) => !processes.some((seen) => seen.pid === one.pid && !isSame(seen, one))).map(({ pid }) => pid);
  const asking = callers(processes);
  const traces = processes.filter((seen) => !running.includes(seen) && (!asking.has(seen.pid) || seen.text.includes(`${ATTEMPT_VARIABLE}=${attemptId}`)) && (groups.includes(seen.group) || seen.text.includes(attemptId) || seen.folder?.includes(attemptId)));
  return { running, traces };
}

/** When a process began, in milliseconds or ticks: for comparing two of one machine. */
const beganAt = ({ startedAt }: Pick<SeenProcess, "startedAt">) => (/^\d+$/.test(startedAt) ? Number(startedAt) : Date.parse(`${startedAt} UTC`));
/** An orphan in the attempt's folder that is no older than `since`: whoever started it is gone, and a person's own terminal has a parent. */
const isOrphanSince = (seen: SeenProcess, attemptId: string, since: number) => seen.parent === 1 && seen.folder?.includes(attemptId) === true && beganAt(seen) >= since;
/**
 * What a command has left behind, once it is over: the rest of its group, what
 * carries the attempt's variable, and an orphan in the attempt's folder that is
 * younger than the command. `others` work there, too, but may be a person's own.
 */
export function leftBy(machine: Machine, attemptId: string, command: ProcessIdentity): { left: SeenProcess[]; others: SeenProcess[] } {
  const { running, traces } = sightingOf(machine, attemptId, [command]);
  const isOfCommand = (seen: SeenProcess) => seen.group === command.pid || seen.text.includes(`${ATTEMPT_VARIABLE}=${attemptId}`) || isOrphanSince(seen, attemptId, beganAt(command));
  const seen = traces.filter(({ pid }) => pid !== process.pid);
  return { left: [...running, ...seen.filter(isOfCommand)], others: seen.filter((one) => !isOfCommand(one) && one.folder?.includes(attemptId)) };
}

/** Git that goes on by itself after whoever started it was stopped. Its path may have spaces. */
export const isGit = ({ text }: SeenProcess) => /^(\/.*\/)?git(-[a-z-]+)? /.test(text);

/**
 * Ends the processes that were started for an attempt: the one that is known,
 * if `known` is given, with its group, and all that carry the attempt's variable.
 * Only what was just seen, and by more than its PID. A person's own terminal in
 * the folder is not among them. Gives how many were told.
 * `unnamedSince`: a command began then, and its runner was gone before it wrote down which process that is. A Mac
 * does not show the variables of its own programs, such as bash, so it is known as an orphan.
 */
export async function signalAttempt(attemptId: string, noted: readonly ProcessIdentity[], signal: "SIGTERM" | "SIGKILL", unnamedSince: string | null = null): Promise<number> {
  const machine = await lookAround({ withFolders: unnamedSince !== null });
  if (!machine) return 0;
  // The system gives whole seconds.
  const since = unnamedSince === null ? Infinity : Math.floor(Date.parse(unnamedSince) / 1000) * 1000;
  const known = [...noted, ...machine.processes.filter((seen) => isOrphanSince(seen, attemptId, since)).map(({ pid, startedAt }) => ({ boot: machine.boot, pid, startedAt }))];
  const { running, traces } = sightingOf(machine, attemptId, known);
  const groups = new Set(known.map(({ pid }) => pid));
  const targets = [...running, ...traces.filter(({ group, text }) => groups.has(group) || text.includes(`${ATTEMPT_VARIABLE}=${attemptId}`))].filter(({ pid }) => pid !== process.pid);
  for (const { pid } of targets) {
    try {
      process.kill(pid, signal);
    } catch {
      // It has ended meanwhile.
    }
  }
  return targets.length;
}
