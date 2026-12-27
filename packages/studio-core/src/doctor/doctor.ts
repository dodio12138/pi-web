// Whether a whole Studio is sound (M6-ADR-0080). It reads and never writes: not
// an index, not a log, not a journal beside a database. It may be asked while
// everybody else goes on working, and what is only in the middle of something is
// not called damage: whatever is found is looked at once more a moment later.
//
// It has no rules of its own about what is sound. Those are of the ones who read
// each thing for their work. They stop at the first damage; this goes on with
// the next thing.

import { constants } from "node:fs";
import { access, realpath, stat, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StudioError } from "#protocol/errors.ts";
import { type BackupRecord } from "#backup/record.ts";
import { STUDIO_FILE } from "#backup/inventory.ts";
import { assertVersion } from "#execution/git.ts";
import type { SolverPort } from "#resolver/process.ts";
import { SOLVER_PROTOCOL } from "#resolver/wire.ts";
import { openDiskStore } from "#registry/disk-store.ts";
import { readStudio } from "#registry/studio.ts";
import { codeOf, statOrNull } from "#storage/files.ts";
import { probeStorage } from "#storage/index.ts";
import { type Finding, assertRefused, finding, isDamage, isNewer, keyOf } from "#doctor/findings.ts";
import { type Tasks, lookAtAttempts, lookAtDatabases, lookAtIndex } from "#doctor/databases.ts";
import { lookAtLibrary, lookAtRecords, moveOut } from "#doctor/library.ts";
import { lookAtProject } from "#doctor/projects.ts";

/** Less than this is no room to work in: a database alone asks for more when it is opened. */
const LITTLE_BYTES = 16 * 1024 * 1024;
const AGAIN_MS = 250;

export interface DoctorOptions {
  /** Whatever stands there. */
  studioRoot: string;
  /** Reads every byte of what Studio keeps, instead of only looking whether it is there and as long as it should be. */
  verify?: boolean;
  /** `build`: the words of the command that makes the program. */
  solver?: { port: SolverPort; build: string[] };
  signal?: AbortSignal;
  /** Between 0 and 1. */
  onProgress?: (part: number) => void;
  /** Between two looks at the same thing. */
  pauseMs?: number;
}
export interface Diagnosis {
  /** The worst first. Empty when there is nothing to say. */
  findings: Finding[];
  isVerified: boolean;
  /** What was looked at. Null when that could not be read. */
  counts: { releases: number; projects: number | null };
  /** The last one that was finished. `isThere`: its folder can be found now. */
  backup: BackupRecord & { isThere: boolean } | null;
}

/** The Studio's own file. Whether anything else of it can be read does not depend on that. */
async function lookAtItself(root: string, backup: BackupRecord | null): Promise<Finding[]> {
  const init = ["studio", "init", "--path", root, "--name", "Studio"];
  try {
    await readStudio(root);
    return [];
  } catch (error) {
    if (isNewer(error)) return [finding("studio.newer")];
    if (isDamage(error)) return [finding("studio.damaged", { name: root, commands: [moveOut(root, STUDIO_FILE), init] })];
    if (await statOrNull(join(root, STUDIO_FILE)).then(Boolean, () => true)) {
      assertRefused(error);
      return [finding("path.unreadable", { name: STUDIO_FILE })];
    }
    const hasRest = await statOrNull(join(root, ".studio")).then(Boolean, () => false);
    return [finding("studio.missing", { name: root, commands: hasRest ? [init] : [["studio", "restore", backup?.folder ?? "<a backup>", "--to", root, "--apply"]] })];
  }
}

async function lookAtDisk(folder: string): Promise<Finding[]> {
  const refused = await access(folder, constants.W_OK).then(() => null, (error: unknown) => error);
  if (codeOf(refused) === "EROFS") return [finding("disk.readOnly", { name: folder })];
  if (refused) return [finding("path.unreadable", { name: folder })];
  const disk = await statfs(folder).catch(() => null);
  return disk && disk.blocks > 0 && disk.bavail * disk.bsize < LITTLE_BYTES ? [finding("disk.full", { name: folder, sizeBytes: disk.bavail * disk.bsize })] : [];
}

async function lookAtPrograms(solver: DoctorOptions["solver"]): Promise<Finding[]> {
  const findings: Finding[] = [];
  try {
    const { walResetBug } = probeStorage();
    if (walResetBug) findings.push(finding("node.unfit", { name: process.version }));
  } catch (error) {
    assertRefused(error);
    findings.push(finding("node.unfit", { name: process.version }));
  }
  await assertVersion("/").catch((error: unknown) => { assertRefused(error); findings.push(finding("git.missing")); });
  if (solver) {
    // The smallest question there is: one thing, of which there is one.
    const reply = await solver.port.solve({ protocol: SOLVER_PROTOCOL, maxSteps: 100, explainSteps: 100, packages: [1], roots: [{ target: 0, allowed: [0] }], edges: [], exclusions: [], first: [], holds: [] });
    if (!("answer" in reply) || reply.answer.status !== "solved") findings.push(finding("failure" in reply && reply.failure === "missing" ? "solver.missing" : "solver.broken", { commands: [solver.build] }));
  }
  return findings;
}

const ORDER = { broken: 0, look: 1, note: 2 };

export async function examineStudio({ studioRoot, verify = false, solver, signal, onProgress = () => {}, pauseMs = AGAIN_MS }: DoctorOptions): Promise<Diagnosis> {
  const root = await realpath(resolve(studioRoot)).catch(() => resolve(studioRoot));
  const store = openDiskStore(root);
  const found: Finding[] = [];
  /** Keeps what a second look finds, too. */
  const look = async (work: () => Promise<Finding[]>): Promise<void> => {
    signal?.throwIfAborted();
    const first = await work();
    if (first.length === 0) return;
    await delay(pauseMs);
    signal?.throwIfAborted();
    const again = new Map((await work()).map((one) => [keyOf(one), one]));
    found.push(...first.flatMap((one) => again.get(keyOf(one)) ?? []));
  };
  try {
    if (!(await statOrNull(root).catch(() => null))?.isDirectory()) {
      return { findings: [...await lookAtItself(root, null), ...await lookAtPrograms(solver)], isVerified: verify, counts: { releases: 0, projects: null }, backup: null };
    }
    let records = await lookAtRecords(root);
    await look(async () => (records = await lookAtRecords(root)).findings);
    const { projects, sources, backup: last } = records;
    const isThere = last !== null && await access(last.folder).then(() => true, () => false);
    const backup = isThere ? last : null;
    await look(() => lookAtItself(root, backup));
    // Whether a folder is a project of this Studio is only said by both of them.
    const isKnown = found.every(({ rule, name }) => !rule.startsWith("studio.") && name !== STUDIO_FILE);
    await look(async () => {
      const folders = [root, ...(projects ?? []).map((project) => project.root)];
      // Of each disk once.
      const disks = new Map<number, string>();
      for (const folder of folders) await stat(folder).then(({ dev }) => { if (!disks.has(dev)) disks.set(dev, folder); }, () => {});
      return (await Promise.all([...disks.values()].map(lookAtDisk))).flat();
    });
    await look(() => lookAtPrograms(solver));
    onProgress(0.05);

    let releases = 0;
    let isFirst = true;
    const sound = new Set<string>();
    await look(async () => {
      const library = await lookAtLibrary({ root, store, sources, backup, verify, sound, signal, onBytes: (done, total) => { if (isFirst) onProgress(0.05 + 0.75 * done / Math.max(1, total)); } });
      ({ releases } = library);
      isFirst = false;
      return library.findings;
    });
    onProgress(0.8);

    let tasks: Tasks | null = null;
    await look(async () => {
      // The lists are read again with them: what is just being deleted stands there first.
      const databases = await lookAtDatabases(root, await lookAtRecords(root), backup);
      ({ tasks } = databases);
      return databases.findings;
    });
    await look(() => lookAtIndex(root));
    let seen: Tasks | null = tasks;
    if (projects && isKnown) await look(async () => {
      seen ??= (await lookAtDatabases(root, records, backup)).tasks;
      const found = seen ? await lookAtAttempts(root, seen, projects) : [];
      // The next look is at them as they are then.
      seen = null;
      return found;
    });
    for (const [index, project] of (isKnown ? projects ?? [] : []).entries()) {
      await look(() => lookAtProject({ root, store, project, verify, signal }));
      onProgress(0.85 + 0.15 * (index + 1) / projects!.length);
    }
    onProgress(1);
    const findings = [...new Map(found.map((one) => [keyOf(one), one])).values()].sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
    return { findings, isVerified: verify, counts: { releases, projects: projects?.length ?? null }, backup: last && { ...last, isThere } };
  } catch (error) {
    if (signal?.aborted) throw new StudioError("CANCELLED", { reason: "requested" });
    throw error;
  }
}
