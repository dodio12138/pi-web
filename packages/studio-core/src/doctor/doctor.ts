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
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StudioError } from "#protocol/errors.ts";
import type { BackupRecord } from "#backup/record.ts";
import { DATABASES, STUDIO_FILE, databasePath } from "#backup/inventory.ts";
import { assertVersion } from "#execution/git.ts";
import type { SolverPort } from "#resolver/process.ts";
import { SOLVER_PROTOCOL } from "#resolver/wire.ts";
import { openDiskStore } from "#registry/disk-store.ts";
import { readStudio } from "#registry/studio.ts";
import { codeOf, statOrNull } from "#storage/files.ts";
import { probeStorage } from "#storage/index.ts";
import { type Finding, assertRefused, finding, inOrder, isDamage, isNewer, keyOf } from "#doctor/findings.ts";
import { type Tasks, lookAtAttempts, lookAtDatabases, lookAtIndex } from "#doctor/databases.ts";
import { type LostRelease, type Records, lookAtLibrary, lookAtRecords } from "#doctor/library.ts";
import { lookAtLock, lookAtProject } from "#doctor/projects.ts";
import { Remedies, remediesFor } from "#doctor/remedies.ts";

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
  /** In the order in which they can be put right. Empty when there is nothing to say. */
  findings: Finding[];
  isVerified: boolean;
  /** What was looked at. Null when that could not be read. */
  counts: { releases: number; projects: number | null };
  /** The last one that was finished. `isThere`: its folder can be found now. */
  backup: BackupRecord & { isThere: boolean } | null;
}

/** The Studio's own file. Whether anything else of it can be read does not depend on that. */
async function lookAtItself(ways: Remedies): Promise<Finding[]> {
  const { root } = ways;
  const init = ["studio", "init", "--path", root, "--name", "Studio"];
  try {
    await readStudio(root);
    return [];
  } catch (error) {
    if (isNewer(error)) return [finding("studio.newer")];
    if (isDamage(error)) return [finding("studio.damaged", { name: root, commands: [ways.moveOut(STUDIO_FILE), init] })];
    if (await statOrNull(join(root, STUDIO_FILE)).then(Boolean, () => true)) {
      assertRefused(error);
      return [finding("path.unreadable", { name: STUDIO_FILE })];
    }
    const hasRest = await statOrNull(join(root, ".studio")).then(Boolean, () => false);
    return [finding("studio.missing", { name: root, commands: hasRest ? [init] : [["studio", "restore", "<a backup>", "--to", root, "--apply"]] })];
  }
}

const hasDatabase = async (root: string) => (await Promise.all(DATABASES.map((name) => statOrNull(join(root, databasePath(name))).then(Boolean, () => true)))).some(Boolean);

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
      return { findings: [...await lookAtItself(new Remedies(root, null, false, null)), ...await lookAtPrograms(solver)], isVerified: verify, counts: { releases: 0, projects: null }, backup: null };
    }
    let ways = await remediesFor(root, signal);
    let records: Records | null = null;
    await look(async () => {
      // What was put back meanwhile is not lost any more.
      if (records) ways = await remediesFor(root, signal);
      return (records = await lookAtRecords(ways)).findings;
    });
    const { projects, sources } = records!;
    await look(() => lookAtItself(ways));
    await look(() => lookAtLock(ways, root, basename(root)));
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

    let indexed: LostRelease[] = [];
    await look(async () => {
      const index = await lookAtIndex(ways);
      indexed = index.releases;
      return index.findings;
    });
    let releases = 0;
    let isFirst = true;
    const [sound, nameless] = [new Set<string>(), { found: null }];
    await look(async () => {
      const library = await lookAtLibrary({ ways, store, sources, projects, indexed, verify, sound, nameless, signal, onBytes: (done, total) => { if (isFirst) onProgress(0.05 + 0.75 * done / Math.max(1, total)); } });
      ({ releases } = library);
      isFirst = false;
      return library.findings;
    });
    onProgress(0.8);

    let tasks: Tasks | null = null;
    await look(async () => {
      // The lists are read again with them: what is just being deleted stands there first.
      const databases = await lookAtDatabases(ways, await lookAtRecords(ways));
      ({ tasks } = databases);
      return databases.findings;
    });
    let seen: Tasks | null = tasks;
    if (projects && isKnown) await look(async () => {
      seen ??= (await lookAtDatabases(ways, records!)).tasks;
      const found = seen ? await lookAtAttempts(root, seen, projects) : [];
      // The next look is at them as they are then.
      seen = null;
      return found;
    });
    for (const [index, project] of (isKnown ? projects ?? [] : []).entries()) {
      await look(() => lookAtProject({ ways, store, project, verify, signal }));
      onProgress(0.85 + 0.15 * (index + 1) / projects!.length);
    }
    onProgress(1);
    // Of a backup without a seal it is only worth a word when it would have helped.
    if (ways.distrust === "changed" || (ways.distrust === "unknown" && found.some(({ severity }) => severity === "broken"))) found.push(finding(`backups.${ways.distrust}`, { name: ways.last!.folder }));
    // A new Studio has nothing in it, and so has one that has lost everything.
    if (isKnown && projects?.length === 0 && sources?.length === 0 && releases === 0 && !found.some(({ severity }) => severity === "broken") && !await hasDatabase(root)) {
      found.push(finding("studio.empty", { commands: [["studio", "restore", "<a backup>", "--to", ways.free(`${root}-new`), "--apply"]] }));
    }
    const findings = inOrder([...new Map(found.map((one) => [keyOf(one), one])).values()]);
    return { findings, isVerified: verify, counts: { releases, projects: projects?.length ?? null }, backup: ways.last && { ...ways.last, isThere: ways.isThere } };
  } catch (error) {
    if (signal?.aborted) throw new StudioError("CANCELLED", { reason: "requested" });
    throw error;
  }
}
