// Looking whether the whole Studio is sound, for the page (fork only,
// M6-ADR-0080). Runs beside the server, in a process of its own for each time:
// see `runStudioJob()` in lib/studio-tasks.ts.

// @ts-expect-error TS5097: Node needs the extension.
import { examineStudio, type Finding } from "../packages/studio-core/src/doctor/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { processSolver } from "../packages/studio-core/src/resolver/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { atTimes } from "./studio-backup.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { pasteable } from "./studio-commands.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { seenName } from "./studio-seen.ts";

/** `verify`: every byte of the releases, too. `home`: where the command line of Studio is. */
export interface DoctorRequest { job: "doctor"; studioRoot: string; solverPath: string; verify: boolean; home: string }
export interface SeenFinding extends Omit<Finding, "commands"> {
  /** Each as it can be pasted. */
  commands: string[];
}
export interface DoctorAnswer { findings: SeenFinding[]; count: number }

const MAX_SHOWN = 50;
export const isDoctorRequest = (request: object): request is DoctorRequest => "job" in request && request.job === "doctor";

export async function doctorWork({ studioRoot, solverPath, verify, home }: DoctorRequest, signal: AbortSignal, say: (progress: { done: number; total: number }) => void): Promise<DoctorAnswer> {
  const onProgress = atTimes(say);
  const { findings } = await examineStudio({ studioRoot, verify, solver: { port: processSolver({ command: solverPath }), build: [] }, signal, onProgress: (part) => onProgress(part, 1) });
  // What harms nothing is for the command line, and that the solver is not built the settings say already.
  const own = findings.filter(({ rule, severity }) => (severity !== "note" || rule === "studio.empty") && rule !== "solver.missing");
  return { count: own.length, findings: own.slice(0, MAX_SHOWN).map((one) => ({ ...one, name: one.name === null ? null : seenName(one.name), ...(one.names ? { names: one.names.map(seenName) } : {}), ...(one.at?.pointer ? { at: { ...one.at, pointer: seenName(one.at.pointer) } } : {}), commands: one.commands.map((words) => pasteable(words, home)) })) };
}
