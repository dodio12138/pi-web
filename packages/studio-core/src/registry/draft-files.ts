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
import type { TreeEntry } from "#protocol/manifest.ts";
import { pathSetIssues, relativePathProblem, type PathEntry } from "#protocol/path.ts";
import type { BlobDigest } from "#protocol/schema/common.ts";
import { fileError } from "#storage/files.ts";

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
  problems: Finding[];
  exclusions: Finding[];
}

const CHUNK_BYTES = 256 * 1024;

const VERSION_CONTROL = new Set([".git", ".hg", ".svn"]);
const SYSTEM_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/** Left out of the package and reported. Nothing below such a directory is looked at. */
function exclusionRule(name: string): string | null {
  const lower = name.toLowerCase();
  if (VERSION_CONTROL.has(lower)) return "exclude.versionControl";
  if (SYSTEM_FILES.has(lower) || lower.startsWith("._")) return "exclude.systemFile";
  if (lower === ".studio") return "exclude.studioState";
  return null;
}

const SECRET_NAMES = new Set([
  ".netrc", "_netrc", ".npmrc", ".pypirc", ".git-credentials", ".htpasswd", ".pgpass", "credentials.json", "auth.json",
  ".ssh", ".aws", ".gnupg", ".kube",
]);
const SECRET_PATTERNS = [
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/,
  /\.(?:p12|pfx|jks|keystore|ppk|kdbx|mobileprovision)$/,
  /^\.env(?:rc|\..+)?$/,
  /^(?:client_secret|service[-_]account).*\.json$/,
];
const ENV_TEMPLATE = /^\.env\.(?:example|sample|template)$/;

/** Refused rather than left out: the author has to notice it, and the package may not work without it. */
function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_NAMES.has(lower) || (SECRET_PATTERNS.some((pattern) => pattern.test(lower)) && !ENV_TEMPLATE.test(lower));
}

/** Why publishing would never put a file with this name into a tree, or null. */
export const refusedNameRule = (name: string): string | null => exclusionRule(name) ?? (isSecretName(name) ? "secret.fileName" : null);

const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----/;
const PRIVATE_KEY_WORDS = "PRIVATE KEY";
/** Longer than any header above, so one cut by a chunk border is still seen. */
const PRIVATE_KEY_OVERLAP = 128;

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

async function listDraft(root: string, limits: DraftLimits): Promise<Listing> {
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

  const visit = async (directory: string): Promise<void> => {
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
      const path = directory === "" ? name : `${directory}/${name}`;
      const excluded = exclusionRule(name);
      if (excluded) {
        listing.exclusions.push({ path, rule: excluded });
        continue;
      }
      const stat = await statInDraft(join(root, path));
      const rule = stat ? refusal(path, name, isUtf8, stat) : "file.unreadable";
      if (!stat || rule) {
        kept += 1;
        listing.problems.push({ path, rule: rule ?? "file.unreadable" });
      } else if (stat.isDirectory()) {
        kept += 1;
        await visit(path);
        if (!listing.complete) return;
      } else {
        listing.files.set(path, stat);
        if (path === DRAFT_MANIFEST) listing.exclusions.push({ path, rule: "exclude.manifestSource" });
        else kept += 1;
      }
    }
    if (kept === 0 && directory !== "") listing.emptyDirectories.push(directory);
  };
  await visit("");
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
async function settledListing(root: string, limits: DraftLimits): Promise<Listing> {
  const listing = await listDraft(root, limits);
  const recent = BigInt(Date.now() - CLOCK_TICK_MS) * BigInt(1_000_000);
  if (![...listing.files.values()].some((stat) => stat.ctimeNs > recent)) return listing;
  await delay(CLOCK_TICK_MS);
  return listDraft(root, limits);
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

/** Finds a private key's header in a stream of chunks. */
function privateKeyScan() {
  let tail: Uint8Array = new Uint8Array();
  let found = false;
  return {
    add(chunk: Uint8Array) {
      if (found) return;
      const window = Buffer.concat([tail, chunk]);
      found = window.includes(PRIVATE_KEY_WORDS) && PRIVATE_KEY.test(window.toString("latin1"));
      tail = window.subarray(-PRIVATE_KEY_OVERLAP);
    },
    get found() {
      return found;
    },
  };
}

/**
 * Lists and hashes a draft. Every file is stated before and after the whole
 * read, and nothing may differ, so all of it existed together at one moment.
 * Throws PLAN_STALE otherwise; problems of the draft itself are returned.
 * `isPublished`: a directory made of a release's tree, which has no resource.yaml.
 */
export async function readDraftFiles(directory: string, limits: DraftLimits, { isPublished = false } = {}): Promise<DraftFiles> {
  assertSupportedPlatform();
  let root: string;
  try {
    // The caller chose the directory, so a link in its own path is trusted.
    root = await realpath(directory);
    if (!(await lstat(root)).isDirectory()) throw new StudioError("NOT_FOUND_OR_DENIED", {});
  } catch (error) {
    throw error instanceof StudioError ? error : new StudioError("NOT_FOUND_OR_DENIED", {}, { cause: error });
  }

  const listing = await settledListing(root, limits);
  const { exclusions, emptyDirectories } = listing;
  const problems = [...listing.problems];
  const files = new Set([...listing.files.keys()].filter((path) => path !== DRAFT_MANIFEST));
  const result = (entries: TreeEntry[] | null, manifest: Uint8Array | null): DraftFiles => {
    const byPath = (a: Finding, b: Finding) => compareCodeUnits(a.path, b.path) || compareCodeUnits(a.rule, b.rule);
    const paths = listing.complete ? { files, directories: new Set(listing.directories.keys()) } : null;
    return { entries, paths, manifest, problems: problems.sort(byPath), exclusions: exclusions.sort(byPath) };
  };
  // The rest of the draft is unknown, so nothing more can be said about it.
  if (!listing.complete) return result(null, null);

  const source = listing.files.get(DRAFT_MANIFEST);
  const content = [...listing.files].filter(([path]) => files.has(path));
  let manifest: Uint8Array | null = null;
  if (source && source.size > limits.maxManifestBytes) problems.push({ path: DRAFT_MANIFEST, rule: "input.tooLarge" });
  else if (source) {
    const chunks: Uint8Array[] = [];
    const keys = privateKeyScan();
    if (await readListed(root, DRAFT_MANIFEST, source, (chunk) => { chunks.push(chunk); keys.add(chunk); })) manifest = Buffer.concat(chunks);
    else problems.push({ path: DRAFT_MANIFEST, rule: "file.unreadable" });
    // What it says is published too, in the manifest.
    if (keys.found) problems.push({ path: DRAFT_MANIFEST, rule: "secret.privateKey" });
  } else if (!isPublished && !problems.some((problem) => problem.path === DRAFT_MANIFEST)) problems.push({ path: DRAFT_MANIFEST, rule: "draft.manifestMissing" });

  const paths: PathEntry[] = [
    ...content.map(([path]) => ({ path, type: "file" as const })),
    ...emptyDirectories.map((path) => ({ path, type: "directory" as const })),
  ];
  for (const { pointer, rule } of pathSetIssues(paths)) problems.push({ path: paths[Number(pointer.split("/")[1])].path, rule });

  const total = content.reduce((sum, [, stat]) => sum + Number(stat.size), 0);
  if (total > limits.maxTotalBytes) {
    problems.push({ path: "", rule: "draft.tooLarge" });
    return result(null, manifest);
  }

  const entries: TreeEntry[] = emptyDirectories.map((path) => ({ type: "directory", path }));
  for (const [path, stat] of content) {
    const hash = createHash("sha256");
    const keys = privateKeyScan();
    if (!await readListed(root, path, stat, (chunk) => { hash.update(chunk); keys.add(chunk); })) {
      problems.push({ path, rule: "file.unreadable" });
      continue;
    }
    if (keys.found) problems.push({ path, rule: "secret.privateKey" });
    entries.push({
      type: "file", path, blobDigest: `sha256:${hash.digest("hex")}` as BlobDigest, sizeBytes: Number(stat.size), executable: (Number(stat.mode) & 0o100) !== 0,
    });
  }

  if (!isSameState(listing, await listDraft(root, limits))) throw draftChanged();
  return result(problems.length === 0 ? entries : null, manifest);
}
