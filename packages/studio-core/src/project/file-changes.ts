// Changing many files of a project so that either all of it happens or none
// (M2-ADR-0030). Which files, and why, is the caller's business.
//
// No file system changes several files in one step, so this is a sequence that
// can be taken back: first everything new is written next to the project, then
// the journal, then one file after the other is exchanged. What a program other
// than Studio wrote meanwhile is never overwritten; the change stops instead.

import { link, lstat, mkdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { MAX_ISSUES, StudioError, invalid, type Issue } from "#protocol/errors.ts";
import { createId } from "#protocol/ids.ts";
import type { BlobDigest } from "#protocol/schema/common.ts";
import {
  STAGING_PATH, changeIssues, confirm, directoryProblem, discard, finish, flushNames, isExecutable, isStill, issueAt, look, markDone, placeOf, recover, undo, writeJournal,
  type Look, type Operation, type RecoveryStatus,
} from "#project/change-journal.ts";
import type { ProjectWriter } from "#project/write-lock.ts";
import { codeOf, disk, ensureDirectory, fileError, statOrNull, writeVerified } from "#storage/files.ts";

export interface NewFile {
  digest: BlobDigest;
  sizeBytes: number;
  executable: boolean;
  /** Called at most once, and not at all when the file is there already. */
  read: () => AsyncIterable<Uint8Array>;
}

export interface FileChange {
  /** Relative to the project, by the rules of M0-ADR-0007. */
  path: string;
  /** What has to be there now; null for nothing at all. */
  expected: BlobDigest | null;
  /** Whether that file has to be executable. Without a word here both will do. */
  isExecutableExpected?: boolean;
  /** What is to be there; null removes the file. */
  next: NewFile | null;
  /** Where the file that has to give way is found from then on, below `REPLACED_PATH`. Without a word here it is gone. */
  oldFileTo?: string;
}

export interface ApplyChangesOptions {
  /** Directories that go, too, when a removal leaves them empty. Without a word here an old directory stays. */
  removableDirectories?: readonly string[];
  /** Runs once everything is staged, right before the first file changes, and not when none has to. Its error leaves the project as it was. */
  beforeFirstChange?: () => Promise<void>;
}

type Planned = Pick<FileChange, "path" | "next"> & {
  old: (Look & { type: "file" }) | null;
  /** This one only gives the old file of the change after it another name. */
  isOldFile?: true;
};

function conflict(issues: readonly Issue[]): StudioError {
  const count = issues.length === 1 ? "A file of the project is" : `${issues.length} files of the project are`;
  return new StudioError("DIRTY_CONFLICT", { issues: issues.slice(0, MAX_ISSUES) }, { message: `${count} not as this change expects. Nothing was changed.` });
}

/** How a system says that it gives a file no second name: it knows none, or not for this file, or not on another disk. */
const NO_LINKS = ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"];
function linkError(error: unknown): unknown {
  const code = codeOf(error instanceof StudioError ? error.cause : error);
  return !NO_LINKS.includes(code) ? error : new StudioError("UNSUPPORTED_CAPABILITY", { capability: "filesystem.hardLinks" }, {
    message: "The files of the project need second names in .studio for this, and the file system or the protection of a file does not allow them. Nothing was changed.", cause: error,
  });
}

function assertPaths(changes: readonly FileChange[], removable: readonly string[]): void {
  const issues = [
    // The other names come last, so that a pointer is the number of a change as far as it can be.
    ...changeIssues([...changes.map(({ path }) => ({ path })), ...changes.flatMap(({ oldFileTo }) => (oldFileTo === undefined ? [] : [{ path: oldFileTo, isOldFile: true as const }]))]),
    ...removable.flatMap((path, index) => {
      const rule = directoryProblem(path);
      return rule ? [{ pointer: `/removableDirectories/${index}`, rule }] : [];
    }),
  ];
  if (issues.length > 0) throw invalid(issues, "FileChanges");
}

/** The rule by which a path is not as expected, or null. */
function difference(at: Look, expected: BlobDigest | null, executable?: boolean): string | null {
  if (at.type === "other") return at.rule;
  if (at.type === "missing") return expected === null ? null : "file.missing";
  if (expected === null) return "file.exists";
  return at.digest === expected && (executable === undefined || isExecutable(at) === executable) ? null : "file.changed";
}

function isThere(at: Look, next: NewFile | null): boolean {
  if (at.type !== "file") return at.type === "missing" && next === null;
  return next !== null && at.digest === next.digest && isExecutable(at) === next.executable;
}

/** What there is to do. All that is not as expected is named together. */
async function check(root: string, changes: readonly FileChange[]): Promise<Planned[]> {
  const planned: Planned[] = [];
  const issues: Issue[] = [];
  for (const { path, expected, isExecutableExpected, next, oldFileTo } of changes) {
    const at = await look(root, path);
    if (isThere(at, next)) continue;
    const rule = difference(at, expected, isExecutableExpected);
    if (rule) {
      issues.push(issueAt(path, rule));
      continue;
    }
    const old = at.type === "file" ? at : null;
    // Like any new file, it never takes another one's place.
    if (old && oldFileTo !== undefined) planned.push({ path: oldFileTo, next: null, old: null, isOldFile: true });
    planned.push({ path, next, old });
  }
  if (issues.length > 0) throw conflict(issues);
  return planned;
}

/** The directories that new files need and the project does not have, each after the one it is in. */
async function missingDirectories(root: string, planned: readonly Planned[]): Promise<string[]> {
  const isMissing = new Map<string, boolean>();
  for (const { path, old } of planned) {
    const components = path.split("/");
    for (let depth = 1; !old && depth < components.length; depth += 1) {
      const directory = components.slice(0, depth).join("/");
      if (!isMissing.has(directory)) isMissing.set(directory, (await placeOf(root, directory))?.type === "missing");
    }
  }
  return [...isMissing.keys()].filter((directory) => isMissing.get(directory));
}

/** Writes everything that the change needs next to the project, and then its journal. Nothing in the project is another after it. */
async function stage(root: string, planned: readonly Planned[], removable: readonly string[]): Promise<Operation> {
  const operationId = createId("operation");
  const path = `${STAGING_PATH}/${operationId}`;
  const directory = await ensureDirectory(root, path);
  const own = (index: number, suffix: string) => join(directory, `${index}.${suffix}`);
  try {
    const changes: Operation["journal"]["changes"] = [];
    for (const [index, { path: target, old, next, isOldFile }] of planned.entries()) {
      if (isOldFile) {
        const { digest, mode } = planned[index + 1].old!;
        changes.push({ path: target, old: null, next: { digest, mode }, isOldFile });
        continue;
      }
      if (next) await writeVerified(own(index, "new"), next, next.read(), next.executable ? 0o777 : 0o666);
      const mode = next && (await disk(lstat(own(index, "new")))).mode & 0o7777;
      changes.push({ path: target, old: old && { digest: old.digest, mode: old.mode }, next: next && { digest: next.digest, mode: mode! } });
    }
    const directories = await missingDirectories(root, planned);
    for (const index of directories.keys()) await disk(mkdir(own(index, "dir")));
    for (const [index, { path: target, old }] of planned.entries()) {
      if (!old) continue;
      await link(join(root, target), own(index, "old")).catch((error: unknown) => {
        throw ["ENOENT", "ENOTDIR"].includes(codeOf(error)) ? conflict([issueAt(target, "file.changed")]) : fileError(linkError(error));
      });
      // Of the name just made, so that both are of one file whatever happens in the project.
      if (planned[index - 1]?.isOldFile) await link(own(index, "old"), own(index - 1, "new")).catch((error: unknown) => { throw fileError(linkError(error)); });
    }
    // Only what a removal can leave empty, and the deepest first.
    const emptied = removable.filter((parent) => planned.some((change) => !change.next && change.path.startsWith(`${parent}/`)));
    const operation = { root, path, directory, journal: { operationId, changes, directories, removable: [...new Set(emptied)].sort((a, b) => b.length - a.length) } };
    await writeJournal(operation).catch((error: unknown) => { throw linkError(error); });
    return operation;
  } catch (error) {
    await discard(directory).catch(() => {});
    throw error;
  }
}

/** Exchanges the files, one after the other, each after a last look at what is there. */
async function commit({ root, directory, journal: { changes, directories } }: Operation): Promise<void> {
  for (const [index, path] of directories.entries()) {
    const place = await placeOf(root, path);
    if (!place || place.type === "file") throw conflict([issueAt(path, "path.fileDirectoryConflict")]);
    if (place.type === "directory") continue;
    // Moved, not made: its own name being gone says that this one is ours. One that somebody has just made will do as well.
    await rename(join(directory, `${index}.dir`), place.absolutePath).catch((error: unknown) => {
      if (!["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(codeOf(error))) throw error;
    });
  }
  for (const [index, { path, old, next }] of changes.entries()) {
    const own = (suffix: string) => join(directory, `${index}.${suffix}`);
    const target = join(root, path);
    if (!old) {
      await rename(own("new"), own("put"));
      const place = await placeOf(root, path);
      if (place?.type !== "missing") {
        await rename(own("put"), own("new"));
        throw conflict([issueAt(path, "file.exists")]);
      }
      // Unlike rename, a link never replaces a file.
      await link(own("put"), target).catch(async (error: unknown) => {
        if (codeOf(error) === "ENOENT") throw conflict([issueAt(path, "path.directoryMissing")]);
        if (codeOf(error) !== "EEXIST") throw linkError(error);
        await rename(own("put"), own("new"));
        throw conflict([issueAt(path, "file.exists")]);
      });
      continue;
    }
    if (!next) await rename(own("old"), own("out"));
    const at = await look(root, path);
    const kept = await statOrNull(own(next ? "old" : "out"));
    const isExpected = at.type === "file" && at.digest === old.digest && at.mode === old.mode && kept?.dev === at.stat.dev && kept.ino === at.stat.ino;
    // Nothing stands between the last look and the next step, but they are two: what is saved in between is lost.
    if (!isExpected || !await isStill(target, at.stat)) {
      if (!next) await rename(own("out"), own("old"));
      throw conflict([issueAt(path, difference(at, old.digest) ?? "file.changed")]);
    }
    await (next ? rename(own("new"), target) : unlink(target));
  }
}

/**
 * Makes all of these changes or none, in their order. First takes back what an
 * earlier call was interrupted in. A file that is what it should be already is
 * left alone; any other that is not `expected` is DIRTY_CONFLICT, and nothing
 * is changed. RECOVERY_REQUIRED says that the project is neither as before nor
 * as wanted, because something else changed it meanwhile or the disk refused.
 */
export async function applyChanges(writer: ProjectWriter, changes: readonly FileChange[], { removableDirectories = [], beforeFirstChange }: ApplyChangesOptions = {}): Promise<void> {
  assertPaths(changes, removableDirectories);
  const { root } = writer;
  await writer.exclusively(async () => {
    await recover(root);
    const planned = await check(root, changes);
    if (planned.length === 0) return;
    const operation = await stage(root, planned, removableDirectories);
    try {
      await beforeFirstChange?.();
      await commit(operation);
      await flushNames(root, [...operation.journal.changes.map(({ path }) => path), ...operation.journal.directories]);
      await markDone(operation);
    } catch (error) {
      await undo(operation, error);
      // A directory on another disk is noticed only here, when nothing in it had to be kept.
      throw fileError(codeOf(error) === "EXDEV" ? linkError(error) : error);
    }
    await confirm(operation);
    await finish(operation);
  });
}

/** Takes back a change that was interrupted, or tidies up after one that was made. `applyChanges` does so by itself. */
export async function recoverChanges(writer: ProjectWriter): Promise<{ status: RecoveryStatus }> {
  return { status: await writer.exclusively(() => recover(writer.root)) };
}
