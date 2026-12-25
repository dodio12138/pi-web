// Resources that only agents read (M2-ADR-0031): each release that a project
// uses stands complete in a directory of its own.
//
//   .studio/resources/<slug>-<version>-<12 digits of its digest>/
//   .studio/staging/resources/    those being made, and what a crash left of them
//
// A directory is made elsewhere and gets its name in one step, so one that has
// its name is complete. Its files are not flushed, and nothing keeps others from
// changing them, so it is compared with its tree before anything relies on it.
// All of this happens under the project's lock, except the comparison.

import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createTreeManifest, treeDigest } from "#protocol/digest.ts";
import { StudioError } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import type { ResourceManifest, TreeManifest } from "#protocol/manifest.ts";
import type { RevisionDigest, TreeDigest } from "#protocol/schema/common.ts";
import { STAGING_PATH } from "#project/change-journal.ts";
import { STUDIO_DIRECTORY } from "#project/write-lock.ts";
import { DEFAULT_DRAFT_LIMITS, readDraftFiles } from "#registry/draft-files.ts";
import { disk, ensureDirectory, statOrNull, writeVerified } from "#storage/files.ts";

const RESOURCES_PATH = `${STUDIO_DIRECTORY}/resources`;
const BUILD_PATH = `${STAGING_PATH}/resources`;
const OWN_NAME = /-[0-9a-f]{12}$/;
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
    // Finder writes this one.
    const isForeign = exclusions.some((excluded) => basename(excluded.path) !== ".DS_Store");
    return entries && !isForeign && treeDigest(createTreeManifest(entries)) === digest ? "sound" : "damaged";
  } catch (error) {
    // It changed while it was read. It never should.
    if (error instanceof StudioError && error.code === "PLAN_STALE") return "damaged";
    throw error;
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

/** Gives the directories that were made their places. What stands there is damaged, and makes room first. */
export async function placeDirectories(root: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const [builds, resources] = [await ensureDirectory(root, BUILD_PATH), await ensureDirectory(root, RESOURCES_PATH)];
  for (const [index, name] of paths.map((path) => basename(path)).entries()) {
    const target = join(resources, name);
    if (await disk(statOrNull(target))) await disk(rename(target, join(builds, `damaged-${index}`)));
    await disk(rename(join(builds, name), target));
  }
}

/** Removes the directories of resources for which `isUnneeded` says so. Whatever else somebody put there stays. */
export async function removeDirectories(root: string, isUnneeded: (path: string) => boolean): Promise<void> {
  const { type, absolutePath } = await resolveInsideRoot(root, RESOURCES_PATH);
  if (type !== "directory") return;
  for (const name of await readdir(absolutePath)) {
    if (OWN_NAME.test(name) && isUnneeded(`${RESOURCES_PATH}/${name}`)) await rm(join(absolutePath, name), { recursive: true, force: true });
  }
}
