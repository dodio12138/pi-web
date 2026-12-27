// What stands in the folders of the projects (M6-ADR-0080): project.yaml and the
// lock, an interrupted change, and what Studio has put there. The project's own
// files are nobody's business here.

import { basename, join } from "node:path";
import { StudioError } from "#protocol/errors.ts";
import type { ProjectLock } from "#protocol/project.ts";
import { tryGit } from "#execution/git.ts";
import { look, pendingChanges, placeOf } from "#project/change-journal.ts";
import { LOCK_FILE, readLockFile, readManifestFile } from "#project/files.ts";
import { type Generation, type Projection, generationFile, projectionFile } from "#project/records.ts";
import { type DirectoryState, directoryState } from "#project/resource-directories.ts";
import { isLocked } from "#project/write-lock.ts";
import type { ContentStore } from "#registry/content-store.ts";
import { PROJECT_FILE, type Project } from "#registry/projects.ts";
import { openRelease } from "#registry/release-reader.ts";
import { disk, statOrNull } from "#storage/files.ts";
import { type Finding, assertRefused, finding, isDamage, isNewer } from "#doctor/findings.ts";

export interface ProjectOptions {
  root: string;
  store: ContentStore;
  project: Project;
  verify: boolean;
  signal?: AbortSignal;
}

/** Git gives a file back as it was committed, if it has it. */
async function fromGit(folder: string, name: string): Promise<string[][] | null> {
  const isThere = await tryGit(folder, ["cat-file", "-e", `HEAD:./${name}`]).then(({ code }) => code === 0, () => false);
  return isThere ? [["git", "-C", folder, "checkout", "HEAD", "--", name]] : null;
}

export async function lookAtProject({ root: studioRoot, store, project, verify, signal }: ProjectOptions): Promise<Finding[]> {
  const { projectId, root } = project;
  const gone = finding("project.gone", { name: root, commands: [["studio", "project", "register", "--root", "<its folder now>", "--studio", studioRoot]] });
  if (!(await statOrNull(root).catch(() => null))?.isDirectory()) return [gone];
  let name = basename(root);
  try {
    name = (await readManifestFile({ studioRoot, projectId })).manifest.name;
  } catch (error) {
    if (isNewer(error)) return [finding("studio.newer")];
    const commands = await fromGit(root, PROJECT_FILE);
    if (isDamage(error)) return [finding("project.damaged", { name, commands: commands ?? [] })];
    if (error instanceof StudioError && ["NOT_FOUND_OR_DENIED", "PERMISSION_DENIED"].includes(error.code)) {
      const isLost = await statOrNull(join(root, PROJECT_FILE)).then((stat) => stat === null, () => false);
      return [isLost && commands ? finding("project.damaged", { name, commands }) : gone];
    }
    assertRefused(error);
    return [finding("path.unreadable", { name: join(root, PROJECT_FILE) })];
  }

  const findings: Finding[] = [];
  const again = (hasLock: boolean) => ["studio", "resolve", projectId, "--preview", ...(hasLock ? ["--mode", "frozen"] : []), "--studio", studioRoot];
  let lock: ProjectLock | null = null;
  try {
    lock = (await readLockFile(project))?.lock ?? null;
  } catch (error) {
    if (isNewer(error)) return [finding("studio.newer")];
    if (!isDamage(error)) assertRefused(error);
    findings.push(finding("project.lock", { name, commands: await fromGit(root, LOCK_FILE) ?? [["mv", join(root, LOCK_FILE), join(root, `${LOCK_FILE}.damaged`)], again(false)] }));
  }

  // Whoever changes the project holds its lock. What is not finished meanwhile is only not finished yet.
  let pending: string[] = [];
  try {
    pending = await pendingChanges(root);
  } catch (error) {
    if (await isLocked(root)) return findings;
    if (!isDamage(error)) assertRefused(error);
    return [...findings, finding("project.leftBehind", { name, commands: [["mv", join(root, ".studio/staging"), `${root}-staging`]] })];
  }
  if (await isLocked(root)) return findings;
  if (pending.length > 0) {
    // One that was finished since is not there any more, and another one has another name.
    const left = await pendingChanges(root).catch(() => pending);
    return pending.some((one) => left.includes(one)) ? [...findings, finding("project.interrupted", { name, commands: [["studio", "project", "recover", projectId, "--studio", studioRoot]] })] : findings;
  }

  let [projection, generation]: [Projection | null, Generation | null] = [null, null];
  try {
    [projection, generation] = [(await projectionFile.read(root))?.content ?? null, (await generationFile.read(root))?.content ?? null];
  } catch (error) {
    if (isNewer(error)) return [finding("studio.newer")];
    if (!isDamage(error)) assertRefused(error);
    return [...findings, finding("project.records", { name, commands: [["mkdir", `${root}-records`], ["mv", ...[projectionFile, generationFile].map(({ path }) => join(root, path)), `${root}-records`], again(lock !== null)] })];
  }

  const states: DirectoryState[] = [];
  for (const { instanceId, directory } of generation?.resources ?? []) {
    signal?.throwIfAborted();
    const instance = lock?.instances.find((one) => one.instanceId === instanceId);
    // The lock is another one since, as on another branch: then they are to be made anew anyway.
    if (!instance) continue;
    const isThere = (await statOrNull(join(root, directory)).catch(() => null))?.isDirectory() ?? false;
    states.push(isThere && verify ? await stateOf(studioRoot, store, root, directory, instance) : isThere ? "sound" : "missing");
  }
  const lost = states.filter((state) => state !== "sound").length;
  const changed: string[] = [];
  const missing: string[] = [];
  for (const { path, digest, ownership } of projection?.receipts ?? []) {
    if (ownership !== "managed") continue;
    signal?.throwIfAborted();
    const found = verify ? await look(root, path) : await placeOf(root, path);
    if (!found || found.type === "missing") missing.push(path);
    else if ("digest" in found && found.digest !== digest) changed.push(path);
  }
  // Somebody has begun to change them meanwhile, so what was seen may be half of it.
  if (await isLocked(root) || (await generationFile.read(root).catch(() => null))?.content.generationId !== generation?.generationId) return findings;
  if (lost > 0) findings.push(finding("project.resources", { name, count: lost, commands: [again(true)] }));
  if (missing.length > 0) findings.push(finding("project.files", { name, count: missing.length, commands: [again(lock !== null)] }));
  if (changed.length > 0) findings.push(finding("project.changed", { name, count: changed.length }));
  return findings;
}

async function stateOf(studioRoot: string, store: ContentStore, root: string, directory: string, { libraryId, resourceId, version }: ProjectLock["instances"][number]): Promise<DirectoryState> {
  const release = await openRelease({ studioRoot, store, projectId: null, release: { libraryId, resourceId, version } }).catch((error: unknown) => {
    if (!(error instanceof StudioError)) throw error;
    return null;
  });
  // What is wrong with the release is told by itself.
  return release ? disk(directoryState(root, directory, release.manifest.treeDigest)) : "sound";
}
