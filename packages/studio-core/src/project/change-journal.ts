// What one change of a project's files leaves on the disk while it runs, and how
// it is taken back or finished from that alone (M2-ADR-0030):
//
//   .studio/staging/op_<uuid>/
//     journal.json     what the change is, once everything it needs is here
//     done.json        the same file, once all of it is made
//     <n>.new          the new file of the journal's change n; gone when it stands in the project
//     <n>.old          a second name of the file that was there
//     <n>.put, <n>.out the .new of a creation and the .old of a removal, from the moment they begin
//     <n>.dir          the journal's directory n, which the project does not have yet
//
// A file that a person gave up (M2-ADR-0032) gets another name in
// .studio/replaced/ by a change of its own, right before the one that takes its
// place. It is a second name of the same file, so nothing is copied.
//
// So the names say how far each change got, and a path the change never came to
// is not looked at. All of this happens under the project's lock.

import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { link, readdir, rename, rm, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { canonicalBytes } from "#protocol/canonical.ts";
import { decodeJson, type DecodeLimits } from "#protocol/decode.ts";
import { MAX_ISSUES, StudioError, type Issue } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot, withFileInsideRoot, type ResolvedPath } from "#protocol/fs-path.ts";
import { isId } from "#protocol/ids.ts";
import { foldPath, pathSetIssues, relativePathProblem } from "#protocol/path.ts";
import { BlobDigestSchema, DIGEST_PATTERN, SchemaVersionSchema, type BlobDigest } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { digestOf } from "#protocol/sha256.ts";
import { STUDIO_DIRECTORY } from "#project/write-lock.ts";
import { chunksOf, fileState } from "#registry/draft-files.ts";
import { createFile } from "#registry/studio.ts";
import { codeOf, disk, ensureDirectory, fileError, statOrNull, sync } from "#storage/files.ts";

export const STAGING_PATH = `${STUDIO_DIRECTORY}/staging`;
const JOURNAL_FILE = "journal.json";
const DONE_FILE = "done.json";
/** Room for more than 100,000 changes. */
const JOURNAL_LIMITS: DecodeLimits = { maxBytes: 64 * 1024 * 1024, maxDepth: 8, maxNodes: 4_000_000 };

/** Studio's own files that change together with the project's. */
const STUDIO_FILES: ReadonlySet<string> = new Set([`${STUDIO_DIRECTORY}/projection.json`, `${STUDIO_DIRECTORY}/active-generation.json`]);

/** Where files go that a person gave up: `<UTC time>-<8 hex>/<path in the project>`. Nothing here ever removes one. */
export const REPLACED_PATH = `${STUDIO_DIRECTORY}/replaced`;
const REPLACED_NAME = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;
/** The directory in there for one plan: the digits say which, so that it is found again. */
export const replacedDirectory = (planDigest: string, time: Date): string => `${REPLACED_PATH}/${time.toISOString().replace(/[-:.]/g, "")}${replacedSuffix(planDigest)}`;
export const replacedSuffix = (planDigest: string): string => `-${planDigest.slice("sha256:".length).slice(0, 8)}`;
/** The part of a path that follows the directory of one change in there, "" for that directory or the one above, or null for any other path. */
function insideReplaced(path: string): string | null {
  if (path !== REPLACED_PATH && !path.startsWith(`${REPLACED_PATH}/`)) return null;
  const [name, ...rest] = path.slice(REPLACED_PATH.length + 1).split("/");
  return name === "" || REPLACED_NAME.test(name) ? rest.join("/") : null;
}

function placeProblem(path: string): string | null {
  if (relativePathProblem(path) !== null) return null; // Reported as what it is.
  const components = path.split("/").map(foldPath);
  if (components.includes(".git")) return "path.versionControl";
  return components[0] === STUDIO_DIRECTORY && !STUDIO_FILES.has(path) ? "path.studioState" : null;
}
/** Only the old file of a change may go there, and only by the path of a file that a change may have. */
function replacedProblem(path: string): string | null {
  const inside = insideReplaced(path);
  return inside && !STUDIO_FILES.has(inside) ? placeProblem(inside) : "path.studioState";
}

/** What is wrong with these files as one change, whatever is on the disk. Pointers index into `changes`. */
export function changeIssues(changes: readonly { path: string; isOldFile?: true }[]): Issue[] {
  const places = changes.flatMap(({ path, isOldFile }, index) => {
    const rule = isOldFile ? replacedProblem(path) : placeProblem(path);
    return rule ? [{ pointer: `/${index}/path`, rule }] : [];
  });
  return [...pathSetIssues(changes.map(({ path }) => ({ path, type: "file" }))), ...places];
}
export const pathIssues = (paths: readonly string[]): Issue[] => changeIssues(paths.map((path) => ({ path })));
/** The same for a directory that may be removed. */
export const directoryProblem = (path: string): string | null => relativePathProblem(path) ?? placeProblem(path);
/** The same for one that a change makes. */
function newDirectoryProblem(path: string): string | null {
  const inside = insideReplaced(path);
  return inside === null ? directoryProblem(path) : relativePathProblem(path) ?? (inside ? placeProblem(inside) : null);
}

const StateSchema = strictObject({ digest: BlobDigestSchema, mode: Type.Integer({ minimum: 0, maximum: 0o7777 }) });
const JournalSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  operationId: Type.String(),
  changes: Type.Array(strictObject({
    path: Type.String(), old: Type.Union([StateSchema, Type.Null()]), next: Type.Union([StateSchema, Type.Null()]),
    /** This one only gives the old file of the change after it another name. */
    isOldFile: Type.Optional(Type.Literal(true)),
  })),
  /** Those that the change makes, each after the one it is in. */
  directories: Type.Array(Type.String()),
  /** Those that go when the change leaves them empty, each before the one it is in. */
  removable: Type.Array(Type.String()),
  /** Covers all other fields: it finds damage that still looks like a journal. */
  journalDigest: Type.String({ pattern: DIGEST_PATTERN }),
});
const validator = Compile(JournalSchema);
export type Journal = Omit<Static<typeof JournalSchema>, "schemaVersion" | "journalDigest">;

/** One change on the disk. */
export interface Operation {
  root: string;
  /** Its own directory: relative to the project, and absolute. */
  path: string;
  directory: string;
  journal: Journal;
}

/** A path in an error. Paths are the project's own, so they may be shown; a pointer may not be longer. */
export const issueAt = (path: string, rule: string): Issue => ({ pointer: path.slice(0, 512), rule });

const journalText = (journal: Journal): string => {
  const body = { schemaVersion: 1, ...journal };
  return `${JSON.stringify({ ...body, journalDigest: digestOf(canonicalBytes(body)) })}\n`;
};

/** Null for anything that this code did not write for this operation. */
function parseJournal(input: Uint8Array | string, operationId: string): Journal | null {
  let value: unknown;
  try {
    value = decodeJson(input, JOURNAL_LIMITS);
  } catch {
    return null;
  }
  if (!validator.Check(value)) return null;
  const { journalDigest, ...body } = value;
  if (digestOf(canonicalBytes(body)) !== journalDigest || body.operationId !== operationId) return null;
  const { changes, directories, removable } = body;
  if (changeIssues(changes).length > 0 || directories.some(newDirectoryProblem) || removable.some(directoryProblem)) return null;
  return { operationId, changes, directories, removable };
}

/** From here on the change can be taken back, so everything that takes it back must be on the disk. */
export async function writeJournal({ directory, journal }: Operation): Promise<void> {
  const text = journalText(journal);
  if (!parseJournal(text, journal.operationId)) throw new StudioError("BUDGET_EXCEEDED", { dimension: "changes" }, { message: "These are too many files to change in one step." });
  await disk(sync(directory));
  // Gets its name by a hard link. A file system without them stops here, with nothing changed.
  await createFile(directory, JOURNAL_FILE, text);
}

/** From here on the change is made. It is one step, whatever happens around it. */
export const markDone = ({ directory }: Operation): Promise<void> => rename(join(directory, JOURNAL_FILE), join(directory, DONE_FILE));

export type Look =
  | { type: "missing" }
  | { type: "file"; digest: BlobDigest; mode: number; stat: BigIntStats }
  /** Neither nothing nor an ordinary file that can be read: a directory, a link, another spelling of the name. */
  | { type: "other"; rule: string };

/** What counts of a file's mode, as in a tree. */
export const isExecutable = ({ mode }: { mode: number }) => (mode & 0o100) !== 0;

/** The rule by which a path was refused. A failing disk is no such rule, and is thrown. */
function refusal(error: unknown): string {
  if (!(error instanceof StudioError)) throw fileError(error);
  if (error.code === "PERMISSION_DENIED") return "file.notOrdinary";
  if (error.code === "INVALID_SCHEMA") return (error as StudioError<"INVALID_SCHEMA">).details.issues[0].rule;
  if (error.code === "SOURCE_UNAVAILABLE" && error.retryable) return "file.changing";
  if (error.code !== "NOT_FOUND_OR_DENIED") throw error;
  const code = codeOf(error.cause);
  if (["EACCES", "EPERM"].includes(code)) return "file.unreadable";
  // It was another thing a moment ago.
  if (["", "ENOENT", "ENOTDIR", "ELOOP"].includes(code)) return "file.changing";
  throw fileError(error.cause);
}

/** What stands at a path of the project now. Follows no link. */
export async function look(root: string, path: string): Promise<Look> {
  try {
    const { type } = await resolveInsideRoot(root, path);
    if (type !== "file") return type === "missing" ? { type } : { type: "other", rule: "file.directory" };
    return await withFileInsideRoot(root, path, {}, async (handle, stat): Promise<Look> => {
      const hash = createHash("sha256");
      let length = 0;
      for await (const chunk of chunksOf(handle, Number(stat.size))) {
        length += chunk.length;
        // One that keeps growing must not keep us reading.
        if (length > stat.size) break;
        hash.update(chunk);
      }
      if (fileState(await handle.stat({ bigint: true })) !== fileState(stat)) return { type: "other", rule: "file.changing" };
      return { type: "file", digest: `sha256:${hash.digest("hex")}` as BlobDigest, mode: Number(stat.mode) & 0o7777, stat };
    });
  } catch (error) {
    return { type: "other", rule: refusal(error) };
  }
}

/** Where a path of the project leads, or null when it leads through a link or a file. */
export async function placeOf(root: string, path: string): Promise<ResolvedPath | null> {
  try {
    return await resolveInsideRoot(root, path);
  } catch (error) {
    refusal(error);
    return null;
  }
}

/** Whether a file is still what `look` saw, down to its second names. The last look before it is replaced. */
export async function isStill(path: string, stat: BigIntStats): Promise<boolean> {
  const now = await statOrNull(path);
  return now !== null && fileState(now) === fileState(stat);
}

/** Flushes the lists of names in which these paths stand. */
export async function flushNames(root: string, paths: readonly string[]): Promise<void> {
  for (const parent of new Set(paths.map((path) => dirname(path)))) {
    const place = parent === "." ? { type: "directory", absolutePath: root } : await placeOf(root, parent);
    if (place?.type === "directory") await sync(place.absolutePath);
  }
}

async function removeIfEmpty(root: string, path: string): Promise<void> {
  const place = await placeOf(root, path);
  if (place?.type !== "directory") return;
  await rmdir(place.absolutePath).catch((error: unknown) => {
    if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(codeOf(error))) throw error;
  });
}

/** Removes an operation's directory. The journal goes first: without it the rest means nothing, and may as well go another time. */
export async function discard(directory: string): Promise<void> {
  await rm(join(directory, JOURNAL_FILE), { force: true });
  await rm(directory, { recursive: true, force: true }).catch(() => {});
}

/**
 * Takes one change back, or finds that it never began. Its own files then say
 * so, whatever happens at its path later. Otherwise gives the rule by which
 * nothing was done: what stands there is neither the new file nor the old one,
 * so it is somebody else's.
 */
async function undoChange({ root, directory, journal }: Operation, index: number, names: ReadonlySet<string>): Promise<string | null> {
  const { path, old, next, isOldFile } = journal.changes[index];
  if (names.has(`${index}.${next ? "new" : "old"}`)) return null;
  const own = (suffix: string) => join(directory, `${index}.${suffix}`);
  const target = join(root, path);
  const at = await look(root, path);
  const isNew = at.type === "file" && next !== null && at.digest === next.digest && at.mode === next.mode && await isStill(target, at.stat);
  const theirs = at.type === "other" ? at.rule : "file.changed";
  if (!old) {
    // Whoever writes into the old file writes into all of its names. This one may go all the same: the file has others.
    const put = isOldFile && at.type === "file" ? await statOrNull(own("put")) : null;
    const isSecondName = put !== null && at.type === "file" && put.dev === at.stat.dev && put.ino === at.stat.ino;
    if (isNew || isSecondName) await unlink(target);
    else if (at.type !== "missing") return theirs;
    if (names.has(`${index}.put`)) await rename(own("put"), own("new"));
    return null;
  }

  const kept = own(next ? "old" : "out");
  const keptStat = await statOrNull(kept);
  // A replaced file that is no longer here was put back before.
  if (!keptStat?.isFile()) return (next ? isNew : at.type === "missing") ? "recovery.oldFileMissing" : null;
  if (at.type === "missing") {
    if (dirname(path) !== ".") await ensureDirectory(root, dirname(path));
    // Unlike rename, a link never replaces a file.
    const isTaken = await link(kept, target).then(() => false, (error: unknown) => {
      if (codeOf(error) === "EEXIST") return true;
      throw error;
    });
    if (isTaken) return "file.changed";
  } else if (isNew) await rename(kept, target);
  else if (at.type !== "file" || !(at.digest === old.digest || (at.stat.dev === keptStat.dev && at.stat.ino === keptStat.ino))) return theirs;
  if (next) await rm(kept, { force: true });
  else await rename(kept, own("old"));
  return null;
}

/**
 * Takes a change back as far as it got, in reverse. Repeating it does the rest
 * of what was interrupted. What cannot be taken back is named, and its journal
 * and its old file stay.
 */
export async function undo(operation: Operation, cause?: unknown): Promise<void> {
  const { root, path, directory, journal: { changes, directories } } = operation;
  const issues: Issue[] = [];
  let failure: unknown = null;
  try {
    const names = new Set(await readdir(directory));
    for (const [index, change] of [...changes.entries()].reverse()) {
      try {
        const rule = await undoChange(operation, index, names);
        if (rule) issues.unshift(issueAt(change.path, rule));
      } catch (error) {
        failure ??= error;
        issues.unshift(issueAt(change.path, "recovery.failed"));
      }
    }
    for (const [index, made] of [...directories.entries()].reverse()) if (!names.has(`${index}.dir`)) await removeIfEmpty(root, made);
    await flushNames(root, [...changes.map((change) => change.path), ...directories]);
    if (issues.length === 0) return await discard(directory);
  } catch (error) {
    failure ??= error;
  }
  const reason = failure ? "The disk refused a part of it, so do it again." : "Something else changed these files since: move them to another place, then do it again.";
  throw new StudioError("RECOVERY_REQUIRED", issues.length > 0 ? { issues: issues.slice(0, MAX_ISSUES) } : {}, {
    message: `A change of this project was interrupted and is not taken back completely. ${reason} The files from before it are in ${path}.${issues.length > MAX_ISSUES ? ` Not all ${issues.length} files are named.` : ""}`,
    cause: failure ?? cause,
  });
}

/** The change is made. This makes sure that it stays, before the old files go. */
export async function confirm({ directory }: Operation): Promise<void> {
  await sync(directory).catch((cause: unknown) => {
    throw new StudioError("UNKNOWN", {}, { message: "The files were changed, but it is not certain that all of it is on the disk. Do the same again.", retryable: true, cause });
  });
}

/** Tidies up once a change is made. What cannot go harms nothing. */
export async function finish({ root, directory, journal: { removable } }: Operation): Promise<void> {
  for (const path of removable) await removeIfEmpty(root, path).catch(() => {});
  await flushNames(root, removable).catch(() => {});
  await discard(directory).catch(() => {});
}

const damaged = (path: string) => new StudioError("RECOVERY_REQUIRED", { issues: [issueAt(path, "recovery.damaged")] }, {
  message: "What an interrupted change of this project left behind cannot be read, so nothing was touched. Compare the files there with the project, then remove that directory by hand.",
});

type Found = Operation & { state: "interrupted" | "done" } | { state: "leftover"; directory: string };

async function readOperation(root: string, name: string): Promise<Found> {
  const path = `${STAGING_PATH}/${name}`;
  const place = await placeOf(root, path);
  if (place?.type !== "directory") throw damaged(path);
  const directory = place.absolutePath;
  const names = await readdir(directory);
  const journals = [JOURNAL_FILE, DONE_FILE].filter((file) => names.includes(file));
  if (journals.length === 0) return { state: "leftover", directory };
  const bytes = await readFileInsideRoot(root, `${path}/${journals[0]}`, JOURNAL_LIMITS.maxBytes).catch((error: unknown) => {
    refusal(error);
    return null;
  });
  const journal = bytes && journals.length === 1 ? parseJournal(bytes, name) : null;
  if (!journal) throw damaged(`${path}/${journals[0]}`);
  return { state: journals[0] === DONE_FILE ? "done" : "interrupted", root, path, directory, journal };
}

async function readOperations(root: string): Promise<Found[]> {
  const { type, absolutePath } = await resolveInsideRoot(root, STAGING_PATH);
  if (type === "missing") return [];
  if (type === "file") throw damaged(STAGING_PATH);
  // Anything else there is not this code's.
  const names = (await disk(readdir(absolutePath))).filter((name) => isId("operation", name)).sort();
  const operations: Found[] = [];
  for (const name of names) operations.push(await disk(readOperation(root, name)));
  return operations;
}

/** The changes that began and are not tidied up yet: they were interrupted, or somebody is making them now. Only reads. */
export const pendingChanges = async (root: string): Promise<string[]> => (await readOperations(root)).flatMap((found) => (found.state === "leftover" ? [] : [found.journal.operationId]));
export const hasPendingChange = async (root: string): Promise<boolean> => (await pendingChanges(root)).length > 0;

export type RecoveryStatus = "nothing" | "undone" | "finished";

/** Brings a project to where it was before an interrupted change, or after it if that was made already. */
export async function recover(root: string): Promise<RecoveryStatus> {
  let status: RecoveryStatus = "nothing";
  // All are read before one is touched.
  for (const operation of await readOperations(root)) {
    if (operation.state === "leftover") await disk(discard(operation.directory));
    else if (operation.state === "interrupted") {
      await undo(operation);
      status = "undone";
    } else {
      await confirm(operation);
      await finish(operation);
      if (status === "nothing") status = "finished";
    }
  }
  return status;
}
