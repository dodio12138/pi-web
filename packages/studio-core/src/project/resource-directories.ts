// Resources that only agents read (M2-ADR-0031): each release that a project
// uses stands complete in a directory of its own.
//
//   .studio/resources/<slug>-<version>-<12 digits of its digest>/
//   .studio/staging/resources/    those being made, and what a crash left of them
//
// A directory is made elsewhere and gets its name in one step, so one that has
// its name is complete. Its files are not flushed, and nothing keeps others from
// changing them, so it is compared with its tree before anything relies on it.
// What somebody changed in one all the same is moved to .studio/replaced/, and
// never lost. All of this happens under the project's lock, except the comparison.

import { mkdir, readdir, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { compareCodeUnits } from "#protocol/canonical.ts";
import { createTreeManifest, treeDigest } from "#protocol/digest.ts";
import { StudioError } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import type { ResourceManifest, TreeEntry, TreeManifest } from "#protocol/manifest.ts";
import type { RevisionDigest, TreeDigest } from "#protocol/schema/common.ts";
import { REPLACED_PATH, STAGING_PATH, isExecutable, look } from "#project/change-journal.ts";
import { STUDIO_DIRECTORY } from "#project/write-lock.ts";
import { DEFAULT_DRAFT_LIMITS, readDraftFiles } from "#registry/draft-files.ts";
import { codeOf, disk, ensureDirectory, statOrNull, sync, writeVerified } from "#storage/files.ts";

const RESOURCES_PATH = `${STUDIO_DIRECTORY}/resources`;
const BUILD_PATH = `${STAGING_PATH}/resources`;
const OWN_NAME = /-[0-9a-f]{12}$/;
/** Finder writes this one. */
const FINDER_FILE = ".DS_Store";
/** What was published is there to be read, however large it is. */
const NO_LIMITS = Object.fromEntries(Object.keys(DEFAULT_DRAFT_LIMITS).map((name) => [name, Infinity])) as unknown as typeof DEFAULT_DRAFT_LIMITS;

/** Relative to the project. The name is for people; a version may be longer than a name can be. */
export const resourceDirectory = ({ identity: { slug }, version }: ResourceManifest, revision: RevisionDigest): string =>
  `${RESOURCES_PATH}/${`${slug}-${version}`.slice(0, 200)}-${revision.slice("sha256:".length).slice(0, 12)}`;

export type DirectoryState = "sound" | "missing" | "damaged";

/** Whether a directory holds this tree and nothing else, down to each byte and which files are executable. */
export async function directoryState(root: string, path: string, digest: TreeDigest): Promise<DirectoryState> {
  // A link in place of Studio's own directory is an error, not something to be replaced.
  const { type, absolutePath } = await resolveInsideRoot(root, dirname(path));
  if (type === "missing") return "missing";
  const target = join(absolutePath, basename(path));
  const stat = await disk(statOrNull(target));
  if (!stat?.isDirectory()) return stat ? "damaged" : "missing";
  try {
    const { entries, exclusions } = await readDraftFiles(target, NO_LIMITS, { isPublished: true });
    const isForeign = exclusions.some((excluded) => basename(excluded.path) !== FINDER_FILE);
    return entries && !isForeign && treeDigest(createTreeManifest(entries)) === digest ? "sound" : "damaged";
  } catch (error) {
    // It changed while it was read. It never should.
    if (error instanceof StudioError && error.code === "PLAN_STALE") return "damaged";
    throw error;
  }
}

/** Whether a file is none of anybody's work: it is as it was published, or Finder's. */
async function isNobodys(root: string, path: string, published: TreeEntry | undefined): Promise<boolean> {
  if (basename(path) === FINDER_FILE) return true;
  if (published?.type !== "file") return false;
  const at = await look(root, path);
  return at.type === "file" && at.digest === published.blobDigest && isExecutable(at) === published.executable;
}
const byPath = ({ entries }: TreeManifest) => new Map<string, TreeEntry>(entries.map((entry) => [entry.path, entry]));

/** What somebody changed in a directory or put there, relative to the project. What is only missing is none of it. */
export async function changedIn(root: string, path: string, tree: TreeManifest): Promise<string[]> {
  if (!(await disk(statOrNull(join(root, path))))?.isDirectory()) return [path];
  const [published, changed] = [byPath(tree), [] as string[]];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of (await disk(readdir(join(root, directory), { withFileTypes: true }))).sort((a, b) => compareCodeUnits(a.name, b.name))) {
      const at = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await visit(at);
      else if (!await isNobodys(root, at, published.get(at.slice(path.length + 1)))) changed.push(at);
    }
  };
  await visit(path);
  return changed;
}

/** Moves a directory out of the way, whole, to below `replaced`. False when there is none. */
export async function moveAside(root: string, path: string, replaced: string): Promise<boolean> {
  const from = await ensureDirectory(root, dirname(path));
  if (!await disk(statOrNull(join(from, basename(path))))) return false;
  const to = await ensureDirectory(root, dirname(`${replaced}/${path}`));
  await disk(rename(join(from, basename(path)), join(to, basename(path))));
  await disk(sync(to));
  return true;
}

/** Takes `moveAside` back. What has its place meanwhile goes to where things are made. */
export async function moveBack(root: string, path: string, replaced: string): Promise<void> {
  const target = join(root, path);
  if (await statOrNull(target)) await rename(target, join(await ensureDirectory(root, BUILD_PATH), basename(path)));
  await rename(join(root, replaced, path), target);
  await removeEmpty(root, dirname(`${replaced}/${path}`));
}

/** Of a directory that was moved aside, leaves only what somebody changed. Says whether that is anything. */
export async function keepChanged(root: string, path: string, replaced: string, tree: TreeManifest): Promise<boolean> {
  const [published, top] = [byPath(tree), `${replaced}/${path}`];
  const visit = async (directory: string): Promise<boolean> => {
    let isKept = false;
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const at = `${directory}/${entry.name}`;
      if (entry.isDirectory()) isKept = await visit(at) || isKept;
      else if (await isNobodys(root, at, published.get(at.slice(top.length + 1)))) await rm(join(root, at));
      else isKept = true;
    }
    if (!isKept) await rmdir(join(root, directory));
    return isKept;
  };
  if (!(await statOrNull(join(root, top)))?.isDirectory() || await visit(top)) return true;
  await removeEmpty(root, dirname(top));
  return false;
}

/** Removes a directory and those above it, up to the first that holds something. */
async function removeEmpty(root: string, path: string): Promise<void> {
  for (let at = path; at.startsWith(REPLACED_PATH); at = dirname(at)) {
    try {
      await rmdir(join(root, at));
    } catch (error) {
      if (["ENOTEMPTY", "EEXIST"].includes(codeOf(error) ?? "")) return;
      throw error;
    }
  }
}

/** Removes what was being made. */
export async function clearBuilds(root: string): Promise<void> {
  const { type, absolutePath } = await resolveInsideRoot(root, BUILD_PATH);
  if (type !== "missing") await disk(rm(absolutePath, { recursive: true, force: true }));
}

/** Makes the directory of a release, but does not give it its place yet. */
export async function buildDirectory(root: string, path: string, { entries }: TreeManifest, read: (path: string) => AsyncIterable<Uint8Array>): Promise<void> {
  const directory = join(await ensureDirectory(root, BUILD_PATH), basename(path));
  await disk(mkdir(directory));
  for (const entry of entries) {
    const target = join(directory, entry.path);
    await disk(mkdir(entry.type === "directory" ? target : dirname(target), { recursive: true }));
    if (entry.type === "file") await writeVerified(target, { digest: entry.blobDigest, sizeBytes: entry.sizeBytes }, read(entry.path), entry.executable ? 0o555 : 0o444, { isFlushed: false });
  }
}

/** Gives the directories that were made their places, where nothing may stand any more. */
export async function placeDirectories(root: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const [builds, resources] = [await ensureDirectory(root, BUILD_PATH), await ensureDirectory(root, RESOURCES_PATH)];
  for (const name of paths.map((path) => basename(path))) await disk(rename(join(builds, name), join(resources, name)));
}

/** Removes the directories of resources for which `isUnneeded` says so. Whatever else somebody put there stays. */
export async function removeDirectories(root: string, isUnneeded: (path: string) => boolean): Promise<void> {
  const { type, absolutePath } = await resolveInsideRoot(root, RESOURCES_PATH);
  if (type !== "directory") return;
  for (const name of await readdir(absolutePath)) {
    if (OWN_NAME.test(name) && isUnneeded(`${RESOURCES_PATH}/${name}`)) await rm(join(absolutePath, name), { recursive: true, force: true });
  }
}
