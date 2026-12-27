// Reading a draft directory: what belongs to the package, what is left out, what
// is refused, and proof that everything was read from one unchanged state.
// Never writes, never follows a link (M1-ADR-0020).

import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, opendir, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { compareCodeUnits } from "#protocol/canonical.ts";
import { StudioError } from "#protocol/errors.ts";
import { assertSupportedPlatform, withFileInsideRoot } from "#protocol/fs-path.ts";
import { exclusionRule, isSecretName } from "#protocol/file-names.ts";
import type { TreeEntry } from "#protocol/manifest.ts";
import { pathSetIssues, relativePathProblem, type PathEntry } from "#protocol/path.ts";
import type { BlobDigest } from "#protocol/schema/common.ts";
import { type Mark, type OwnWords, REFUSED_TEXT, textScan } from "#registry/text-scan.ts";
import { codeOf, fileError } from "#storage/files.ts";

export const DRAFT_MANIFEST = "resource.yaml";

export interface DraftLimits {
  /** Files and directories together. */
  maxEntries: number;
  /** Components of a path. */
  maxDepth: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxManifestBytes: number;
}
export const DEFAULT_DRAFT_LIMITS: Readonly<DraftLimits> = Object.freeze({
  maxEntries: 20_000,
  maxDepth: 32,
  maxFileBytes: 2 ** 30,
  maxTotalBytes: 2 ** 32,
  maxManifestBytes: 2 ** 20,
});

/** One thing to tell the author: which path of the draft, and which rule. Paths are the draft's own and may hold any character. */
export interface Finding {
  path: string;
  rule: string;
  /** Where in resource.yaml. */
  pointer?: string;
  line?: number;
  column?: number;
}

export interface DraftFiles {
  /** Null unless every file could be read and no path is refused. */
  entries: TreeEntry[] | null;
  /** The files and directories that would be in the tree; null when a limit ended the listing early. */
  paths: { files: ReadonlySet<string>; directories: ReadonlySet<string> } | null;
  /** The bytes of resource.yaml, or null when it is missing or refused. */
  manifest: Uint8Array | null;
  /** What could be read, also when something keeps it from being a tree. */
  read: readonly TreeEntry[];
  problems: Finding[];
  /** For a person to look at. */
  remarks: Finding[];
  exclusions: Finding[];
}

/** How to read a directory that is no draft of its own (M5-ADR-0070). */
export interface Picking {
  /** Only these files and folders; "" is all of it. The directory's own path has no link in it then. */
  paths: readonly string[];
  /** What Git ignores, in the same form as `paths`: left out, unless it was picked itself. */
  ignored?: ReadonlySet<string>;
  /** Also says where these words stand. */
  own?: OwnWords;
}
export interface ReadingOptions {
  /** A directory made of a release's tree, which has no resource.yaml. */
  isPublished?: boolean;
  pick?: Picking;
  signal?: AbortSignal;
}

const CHUNK_BYTES = 256 * 1024;

/** The draft changed while it was being read: neither its old nor its new state. */
export const draftChanged = (cause?: unknown) =>
  new StudioError("PLAN_STALE", { changed: ["files"] }, { message: "The draft changed while it was being read.", retryable: true, cause });

/** Whether a file that was listed as an ordinary one could not be opened as that: it is gone, or another file, a link or a second name took its place. */
export const isReplaced = (error: StudioError) => error.code === "NOT_FOUND_OR_DENIED" || error.code === "PERMISSION_DENIED" || (error.code === "SOURCE_UNAVAILABLE" && error.retryable === true);

interface Listing {
  files: Map<string, BigIntStats>;
  directories: Map<string, BigIntStats>;
  emptyDirectories: string[];
  problems: Finding[];
  exclusions: Finding[];
  /** False when a limit ended the walk early. */
  complete: boolean;
}

/** Any change to a file's bytes, mode or names shows here: a program cannot set ctime. */
export const fileState = (stat: BigIntStats) => [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

const isForbidden = (error: unknown) => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException | undefined)?.code ?? "");

/** For a path that was there a moment ago: why it cannot be used now. */
function lostEntry(error: unknown): StudioError {
  return ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "") ? draftChanged(error) : fileError(error);
}

/** Null when a parent's permissions forbid it. */
async function statInDraft(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isForbidden(error)) return null;
    throw lostEntry(error);
  }
}

/** The names in a directory, in a fixed order. Null when there are more than `limit`. */
async function namesIn(absolute: string, limit: number): Promise<{ name: string; isUtf8: boolean }[] | null> {
  const names: { name: string; isUtf8: boolean }[] = [];
  // As bytes: Node would otherwise replace what is not UTF-8 without a word.
  const directory = await opendir(absolute, { encoding: "buffer" as BufferEncoding });
  for await (const entry of directory) {
    if (names.length >= limit) return null;
    const bytes = entry.name as unknown as Buffer;
    const name = bytes.toString("utf8");
    names.push({ name, isUtf8: Buffer.from(name, "utf8").equals(bytes) });
  }
  return names.sort((a, b) => compareCodeUnits(a.name, b.name));
}

/** Without those that stand below another one. */
const topmost = (paths: readonly string[]) => [...new Set(paths)].sort(compareCodeUnits).filter((path) => !paths.some((other) => path.startsWith(`${other}/`)));
const assertGoesOn = (signal?: AbortSignal) => { if (signal?.aborted) throw new StudioError("CANCELLED", { reason: "requested" }); };

async function listDraft(root: string, limits: DraftLimits, { pick, signal }: ReadingOptions = {}): Promise<Listing> {
  const listing: Listing = { files: new Map(), directories: new Map(), emptyDirectories: [], problems: [], exclusions: [], complete: true };
  let count = 0;

  /** The rule an entry breaks, or null when it is an ordinary file or directory. */
  const refusal = (path: string, name: string, isUtf8: boolean, stat: BigIntStats): string | null => {
    if (!isUtf8) return "path.notUtf8";
    const problem = relativePathProblem(path);
    if (problem) return problem;
    if (isSecretName(name)) return "secret.fileName";
    if (stat.isSymbolicLink()) return "file.symlink";
    if (stat.isDirectory()) return path.split("/").length > limits.maxDepth ? "draft.tooDeep" : null;
    if (!stat.isFile()) return "file.special";
    if (Number(stat.nlink) > 1) return "file.hardLink";
    if ((Number(stat.mode) & 0o7000) !== 0) return "file.specialMode";
    if (path.split("/").length > limits.maxDepth) return "draft.tooDeep";
    return path !== DRAFT_MANIFEST && stat.size > limits.maxFileBytes ? "file.tooLarge" : null;
  };

  /** One entry with all below it. False when nothing of it will be in the package. */
  const take = async (path: string, name: string, isUtf8: boolean): Promise<boolean> => {
    const excluded = exclusionRule(name) ?? (pick?.ignored?.has(path) && !pick.paths.includes(path) ? "exclude.gitIgnored" : null);
    if (excluded) {
      listing.exclusions.push({ path, rule: excluded });
      return false;
    }
    const stat = await statInDraft(join(root, path));
    const rule = stat ? refusal(path, name, isUtf8, stat) : "file.unreadable";
    if (!stat || rule) listing.problems.push({ path, rule: rule ?? "file.unreadable" });
    else if (stat.isDirectory()) await visit(path);
    else {
      listing.files.set(path, stat);
      if (path === DRAFT_MANIFEST) listing.exclusions.push({ path, rule: "exclude.manifestSource" });
      return path !== DRAFT_MANIFEST;
    }
    return true;
  };

  const visit = async (directory: string): Promise<void> => {
    assertGoesOn(signal);
    const absolute = join(root, directory);
    const before = await statInDraft(absolute);
    let names;
    try {
      names = await namesIn(absolute, limits.maxEntries - count);
    } catch (error) {
      if (!isForbidden(error)) throw lostEntry(error);
      listing.problems.push({ path: directory, rule: "file.unreadable" });
      return;
    }
    // Had it, or a parent, been swapped for a link, the names would be another directory's.
    const after = await statInDraft(absolute);
    if (!before?.isDirectory() || !after || after.dev !== before.dev || after.ino !== before.ino || await realpath(absolute).catch(() => null) !== absolute) throw draftChanged();
    if (names === null) {
      listing.problems.push({ path: directory, rule: "draft.tooManyEntries" });
      listing.complete = false;
      return;
    }
    count += names.length;
    listing.directories.set(directory, after);
    let kept = 0;
    for (const { name, isUtf8 } of names) {
      if (await take(directory === "" ? name : `${directory}/${name}`, name, isUtf8)) kept += 1;
      if (!listing.complete) return;
    }
    if (kept === 0 && directory !== "") listing.emptyDirectories.push(directory);
  };
  /** The folders on the way to it count like those that are walked through. */
  const takePicked = async (path: string): Promise<void> => {
    const unsafe = relativePathProblem(path);
    if (unsafe) return void listing.problems.push({ path, rule: unsafe });
    const names = path.split("/");
    for (let depth = 0; depth < names.length; depth += 1) {
      const folder = names.slice(0, depth).join("/");
      if (listing.directories.has(folder)) continue;
      const name = names[depth - 1] ?? "";
      const stat = await lstat(join(root, folder), { bigint: true }).catch((error: unknown) => { if (codeOf(error) !== "ENOENT") throw lostEntry(error); return null; });
      const rule = !stat ? "file.missing" : depth === 0 ? null : exclusionRule(name) ?? refusal(folder, name, true, stat) ?? (stat.isDirectory() ? null : "file.missing");
      if (rule) return void listing.problems.push({ path, rule });
      listing.directories.set(folder, stat!);
    }
    if (await lstat(join(root, path)).then(() => false, (error: unknown) => codeOf(error) === "ENOENT")) return void listing.problems.push({ path, rule: "file.missing" });
    if (count >= limits.maxEntries) {
      listing.complete = false;
      return void listing.problems.push({ path: "", rule: "draft.tooManyEntries" });
    }
    count += 1;
    await take(path, names.at(-1)!, true);
  };
  if (!pick || pick.paths.includes("")) await visit("");
  else for (const path of topmost(pick.paths)) await takePicked(path);
  return listing;
}

function isSameState(a: Listing, b: Listing): boolean {
  if (a.files.size !== b.files.size || a.directories.size !== b.directories.size) return false;
  for (const [path, stat] of a.files) {
    const other = b.files.get(path);
    if (!other || fileState(other) !== fileState(stat)) return false;
  }
  for (const [path, stat] of a.directories) {
    const other = b.directories.get(path);
    if (!other || other.dev !== stat.dev || other.ino !== stat.ino) return false;
  }
  return JSON.stringify(a.problems) === JSON.stringify(b.problems);
}

/** Longer than a kernel's clock tick, the resolution some file systems give ctime. */
const CLOCK_TICK_MS = 20;

/** A listing in which any later change to a file is certain to show as a new ctime. */
async function settledListing(root: string, limits: DraftLimits, options: ReadingOptions): Promise<Listing> {
  const listing = await listDraft(root, limits, options);
  const recent = BigInt(Date.now() - CLOCK_TICK_MS) * BigInt(1_000_000);
  if (![...listing.files.values()].some((stat) => stat.ctimeNs > recent)) return listing;
  await delay(CLOCK_TICK_MS);
  return listDraft(root, limits, options);
}

/** The bytes of an open file from its start, in chunks the receiver may keep. Reads one byte past the expected size, to notice growth. */
export async function* chunksOf(handle: FileHandle, expectedBytes: number): AsyncGenerator<Uint8Array> {
  for (let position = 0; ;) {
    const chunk = Buffer.allocUnsafeSlow(Math.min(Math.max(expectedBytes - position, 0) + 1, CHUNK_BYTES));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) return;
    position += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
}

/** Reads one listed file in chunks. False when its permissions forbid it. */
async function readListed(root: string, path: string, listed: BigIntStats, onChunk: (chunk: Uint8Array) => void): Promise<boolean> {
  const state = fileState(listed);
  try {
    await withFileInsideRoot(root, path, { refuseHardLinks: true }, async (handle, opened) => {
      if (fileState(opened) !== state) throw draftChanged();
      let length = 0;
      for await (const chunk of chunksOf(handle, Number(listed.size))) {
        length += chunk.length;
        // Before use, so that a file that keeps growing cannot keep us reading.
        if (length > listed.size) throw draftChanged();
        onChunk(chunk);
      }
      if (length !== Number(listed.size) || fileState(await handle.stat({ bigint: true })) !== state) throw draftChanged();
    });
    return true;
  } catch (error) {
    if (!(error instanceof StudioError)) throw fileError(error);
    if (!isReplaced(error)) throw error;
    if (isForbidden(error.cause)) return false;
    throw draftChanged(error);
  }
}

/**
 * Lists and hashes a draft. Every file is stated before and after the whole
 * read, and nothing may differ, so all of it existed together at one moment.
 * Throws PLAN_STALE otherwise; problems of the draft itself are returned.
 */
export async function readDraftFiles(directory: string, limits: DraftLimits, options: ReadingOptions = {}): Promise<DraftFiles> {
  const { isPublished = false, pick, signal } = options;
  assertSupportedPlatform();
  let root: string;
  try {
    // The caller chose the directory, so a link in its own path is trusted.
    root = await realpath(directory);
    if (!(await lstat(root)).isDirectory()) throw new StudioError("NOT_FOUND_OR_DENIED", {});
  } catch (error) {
    throw error instanceof StudioError ? error : new StudioError("NOT_FOUND_OR_DENIED", {}, { cause: error });
  }
  // A folder of a project was looked at before, and has become a link since.
  if (pick && root !== directory) throw draftChanged();

  const listing = await settledListing(root, limits, options);
  const { exclusions, emptyDirectories } = listing;
  const problems = [...listing.problems];
  const remarks: Finding[] = [];
  const read: TreeEntry[] = emptyDirectories.map((path) => ({ type: "directory", path }));
  /** One that was published once stays readable, whatever is refused by now. */
  const note = (path: string, marks: Mark[]) => {
    for (const mark of marks) {
      if (!REFUSED_TEXT.has(mark.rule)) remarks.push({ path, ...mark });
      else if (!isPublished || mark.rule === "secret.privateKey") problems.push({ path, ...mark });
    }
  };
  const files = new Set([...listing.files.keys()].filter((path) => path !== DRAFT_MANIFEST));
  const result = (isWhole: boolean, manifest: Uint8Array | null): DraftFiles => {
    const byPath = (a: Finding, b: Finding) => compareCodeUnits(a.path, b.path) || compareCodeUnits(a.rule, b.rule) || (a.line ?? 0) - (b.line ?? 0);
    const paths = listing.complete ? { files, directories: new Set(listing.directories.keys()) } : null;
    return { entries: isWhole ? read : null, read, paths, manifest, remarks: remarks.sort(byPath), problems: problems.sort(byPath), exclusions: exclusions.sort(byPath) };
  };
  // The rest of the draft is unknown, so nothing more can be said about it.
  if (!listing.complete) return result(false, null);

  const source = listing.files.get(DRAFT_MANIFEST);
  const content = [...listing.files].filter(([path]) => files.has(path));
  let manifest: Uint8Array | null = null;
  if (source && source.size > limits.maxManifestBytes) problems.push({ path: DRAFT_MANIFEST, rule: "input.tooLarge" });
  else if (source) {
    const chunks: Uint8Array[] = [];
    const scan = textScan(pick?.own);
    if (await readListed(root, DRAFT_MANIFEST, source, (chunk) => { chunks.push(chunk); scan.add(chunk); })) manifest = Buffer.concat(chunks);
    else problems.push({ path: DRAFT_MANIFEST, rule: "file.unreadable" });
    // What it says is published too, in the manifest.
    note(DRAFT_MANIFEST, scan.marks());
  } else if (!isPublished && !pick && !problems.some((problem) => problem.path === DRAFT_MANIFEST)) problems.push({ path: DRAFT_MANIFEST, rule: "draft.manifestMissing" });

  const paths: PathEntry[] = [
    ...content.map(([path]) => ({ path, type: "file" as const })),
    ...emptyDirectories.map((path) => ({ path, type: "directory" as const })),
  ];
  for (const { pointer, rule } of pathSetIssues(paths)) problems.push({ path: paths[Number(pointer.split("/")[1])].path, rule });

  const total = content.reduce((sum, [, stat]) => sum + Number(stat.size), 0);
  if (total > limits.maxTotalBytes) {
    problems.push({ path: "", rule: "draft.tooLarge" });
    return result(false, manifest);
  }

  for (const [path, stat] of content) {
    const hash = createHash("sha256");
    const scan = textScan(pick?.own);
    if (!await readListed(root, path, stat, (chunk) => { assertGoesOn(signal); hash.update(chunk); scan.add(chunk); })) {
      problems.push({ path, rule: "file.unreadable" });
      continue;
    }
    note(path, scan.marks());
    read.push({
      type: "file", path, blobDigest: `sha256:${hash.digest("hex")}` as BlobDigest, sizeBytes: Number(stat.size), executable: (Number(stat.mode) & 0o100) !== 0,
    });
  }

  if (!isSameState(listing, await listDraft(root, limits, options))) throw draftChanged();
  return result(problems.length === 0, manifest);
}
