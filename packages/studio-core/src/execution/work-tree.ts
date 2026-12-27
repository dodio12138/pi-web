// The Git work tree of an attempt (M4-ADR-0050): making it, looking at it and
// taking it away again. Whoever does so holds the Studio's lock (steps.ts), and
// may be stopped anywhere: each of these can be done again.
//
//   <repository>-worktrees/<attempt>/                 the work tree
//   refs/heads/studio/<attempt>                       its branch
//   <repository>/.git/worktrees/<attempt>/            what Git keeps about it
//   <repository>/.git/worktrees/<attempt>/studio-run.json    the process that was let in
//
// The person's own work tree, branch, index and stash are not touched.

import { chmod, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Compile } from "typebox/compile";
import { decodeJson } from "#protocol/decode.ts";
import { blobDigest } from "#protocol/digest.ts";
import { StudioError } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import type { StudioId } from "#protocol/ids.ts";
import { type PreviewApplyOptions, applyPlan, previewApply, recoverProject } from "#project/apply.ts";
import { readProjectFiles } from "#project/files.ts";
import { projectionFile } from "#project/records.ts";
import { codeOf, disk, publishFile, statOrNull, temporaryPath } from "#storage/files.ts";
import { type Changes, type ListedTree, changesIn, commitOf, commitsOnlyInBranch, commitsOnlyInTree, git, gitThatWrites, refusal, treeEnvironment, treesOf } from "#execution/git.ts";
import { digestsOf } from "#execution/content.ts";
import { type OwnPlace, ownPlace } from "#execution/own-place.ts";
import { type ProcessIdentity, ProcessIdentitySchema, isGit, lookAround, sightingOf } from "#execution/processes.ts";

/** Where the work tree of an attempt is, as the database has it. Only for looking whether something is there: whoever does more needs an `OwnPlace`. */
export interface TreePlace {
  attemptId: StudioId<"attempt">;
  projectId: StudioId<"project">;
  /** Git's own directory of the repository. */
  repository: string;
  path: string;
  prefix: string;
  branch: string;
}

export const branchFor = (attemptId: string) => `studio/${attemptId}`;
const ownDirectory = ({ repository, attemptId }: Pick<TreePlace, "repository" | "attemptId">) => join(repository, "worktrees", attemptId);
/** For Git in this work tree. */
export const inTree = (place: Pick<TreePlace, "repository" | "attemptId" | "path">) => treeEnvironment({ path: place.path, own: ownDirectory(place), common: place.repository });
/** On the way out it has this name, so that half of it is never taken for the whole. */
const leaving = ({ path }: Pick<TreePlace, "path">) => `${path}.removing`;

interface Owner { studioId: StudioId<"studio">; projectId: StudioId<"project">; attemptId: StudioId<"attempt">; fence: number }
/** Git shows it to whoever lists the work trees, and removes none that has one. It is how Studio knows its own when the database does not. */
const reasonFor = ({ studioId, projectId, attemptId, fence }: Owner) => `Studio ${studioId} ${projectId} ${attemptId} fence ${fence}. To remove it: studio task remove-tree`;
export function ownerOf({ reason }: Pick<ListedTree, "reason">): Owner | null {
  const [, studioId, projectId, attemptId, fence] = /^Studio (studio_[-0-9a-f]{36}) (prj_[-0-9a-f]{36}) (attempt_[-0-9a-f]{36}) fence (\d{1,15})\. /.exec(reason ?? "") ?? [];
  return studioId ? { studioId, projectId, attemptId, fence: Number(fence) } as Owner : null;
}

const MARK = "studio-run.json";
const identity = Compile(ProcessIdentitySchema);
/** The process that was let in, as it stands beside the work tree. An older database does not know of it. */
export async function readMark(place: Pick<TreePlace, "repository" | "attemptId">): Promise<ProcessIdentity | "damaged" | null> {
  const directory = ownDirectory(place);
  try {
    if (!await isThere(join(directory, MARK))) return null;
    const known = decodeJson(await readFileInsideRoot(directory, MARK, 4096));
    return identity.Check(known) ? known : "damaged";
  } catch {
    return "damaged";
  }
}
/** Writes it before the process is let in. False when there is one already. */
export async function writeMark(place: OwnPlace, process: ProcessIdentity): Promise<boolean> {
  const target = join(ownDirectory(place), MARK);
  const temporary = temporaryPath(target);
  try {
    await disk(writeFile(temporary, `${JSON.stringify(process)}\n`, { flag: "wx" }));
    await publishFile(temporary, target);
    return true;
  } catch (error) {
    if (error instanceof StudioError && error.code === "INVALID_SCHEMA") return false;
    throw error;
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export interface TreeState {
  /** Whether its folder is there. */
  hasFolder: boolean;
  /** Whether Git still knows it. */
  isKnown: boolean;
  /** Git writes its index last, so without one not all files are there, and nobody has worked in it. */
  isComplete: boolean;
}
const isThere = async (path: string) => await disk(statOrNull(path).catch((error: unknown) => { if (codeOf(error) === "ENOTDIR") return null; throw error; })) !== null;
export async function stateOfTree(place: TreePlace): Promise<TreeState> {
  const own = ownDirectory(place);
  return { hasFolder: await isThere(place.path), isKnown: await isThere(own), isComplete: await isThere(join(own, "index")) };
}

/** A command that was killed leaves its Git at work. Until that has ended, nobody else may begin. */
async function assertNoGit({ attemptId }: TreePlace): Promise<void> {
  const machine = await lookAround({ withFolders: false });
  if (machine && !sightingOf(machine, attemptId, []).traces.some(isGit)) return;
  throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, {
    message: machine ? "Git is still writing in this work tree, from a command that was stopped. Do it again in a moment." : "This system does not say which processes there are, so nobody knows whether one is still writing in this work tree.", retryable: true,
  });
}

const notKnown = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "tree.notKnownToGit" }] }, { message: "The folder of this work tree is there, but its repository does not know it any more, as after moving that. Nobody can say what is only in there, so look yourself." });

/** Lets the person into every folder here, and follows no link. A removal that has failed may still be at work on others of them. */
async function openFolders(path: string): Promise<void> {
  try {
    if (!(await lstat(path)).isDirectory()) return;
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await openFolders(join(path, entry.name));
  } catch (error) {
    if (codeOf(error) !== "ENOENT") throw error;
  }
}
/** Removes a folder, also when a command has closed one in it, as the caches of some tools are. */
async function takeAway(path: string): Promise<void> {
  const remove = () => rm(path, { recursive: true, force: true, maxRetries: 3 });
  await disk(remove().catch(async (error: unknown) => {
    if (!["EACCES", "EPERM"].includes(codeOf(error))) throw error;
    await openFolders(path);
    await remove();
  }));
}

/** Takes away what is left of a work tree in which nobody has work. */
async function clear(place: OwnPlace): Promise<void> {
  if (await isThere(place.path)) {
    await takeAway(leaving(place));
    await disk(rename(place.path, leaving(place)));
  }
  await takeAway(leaving(place));
  if (!await isThere(place.repository)) return;
  // Twice, because it is locked. Its folder is gone already.
  // By the ID: Git may write the letters of the folders above in another way.
  for (const { path } of await treesOf(place.repository)) if (basename(path) === place.attemptId) await git(place.repository, ["worktree", "remove", "--force", "--force", "--", path]);
  const ref = `refs/heads/${place.branch}`;
  // Commits that nothing else holds keep their branch.
  if (await commitOf(place.repository, ref) && await commitsOnlyInBranch(place.repository, ref) === 0) await git(place.repository, ["branch", "--quiet", "-D", "--", place.branch]);
}

export interface MakeOptions extends Pick<PreviewApplyOptions, "studioRoot" | "store"> {
  place: TreePlace;
  owner: Owner;
  commit: string;
  /** Where the person has the project. */
  projectRoot: string;
  /** Nobody has tried before. */
  isFirst: boolean;
}
export interface MadeTree {
  /** Null when the project has no resources. */
  lockDigest: string | null;
  generationId: StudioId<"generation"> | null;
  /** What is there and not in the commit, but for ignored files: what the project's resources brought, and what Git itself writes differently here. */
  beyondCommit: string[];
  /** The digests of these files as they were then, but for deleted ones: whoever finds the same bytes later knows that nobody has changed them. Not in snapshots of an older Studio. */
  beyondDigests?: Record<string, string>;
}

/** Makes the work tree, or what is missing of it. One that is complete is never written anew: somebody may have worked in it. */
export async function makeTree({ place: named, owner, commit, projectRoot, isFirst, ...options }: MakeOptions): Promise<MadeTree> {
  const place = await ownPlace(options.studioRoot, named);
  const { hasFolder, isKnown, isComplete } = await stateOfTree(place);
  // A Git that was left alone may only just have begun.
  if (!isFirst || hasFolder || isKnown) await assertNoGit(place);
  if (hasFolder && !isKnown) throw notKnown();
  if (!isComplete) {
    await clear(place);
    if (await commitOf(place.repository, `refs/heads/${place.branch}`)) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "branch.exists" }] }, { message: "The branch for this attempt is there already, with commits that nothing else holds. It is left as it is." });
    // It has the name of the person's own folder, which may be any.
    await disk(mkdir(dirname(place.path)).catch((error: unknown) => { if (codeOf(error) !== "EEXIST") throw error; }));
    if (!(await disk(statOrNull(dirname(place.path))))?.isDirectory()) throw refusal("place.notFree");
    // Without files first: that is over at once, and from then on Git and Studio know whose it is.
    await git(place.repository, ["worktree", "add", "--quiet", "--no-checkout", "--lock", "--reason", reasonFor(owner), "-b", place.branch, "--", place.path, commit]);
    await gitThatWrites(place.path, ["reset", "--quiet", "--hard", "--no-recurse-submodules", commit]);
  }
  const applied = await applyResources({ ...options, projectId: place.projectId, at: join(place.path, place.prefix) }, projectRoot);
  const { changed, untracked } = await changesIn(place.path, false, inTree(place));
  const beyondCommit = [...changed, ...untracked];
  return { ...applied, beyondCommit, beyondDigests: await digestsOf(place.path, beyondCommit) };
}

/** Frozen takes the lock as it is, and never asks. */
const NO_SOLVER = { solve: () => Promise.reject(new TypeError("frozen needs no solver")) };

/** The resources of the lock that the commit holds, as `apply --mode frozen` puts them there (M2-ADR-0034). */
async function applyResources(place: Pick<PreviewApplyOptions, "studioRoot" | "store" | "projectId"> & { at: string }, projectRoot: string): Promise<Omit<MadeTree, "beyondCommit" | "beyondDigests">> {
  const { lock } = await readProjectFiles(place.studioRoot, place.projectId, place.at);
  if (!lock) return { lockDigest: null, generationId: null };
  await recoverProject(place);
  const options = { ...place, mode: { type: "frozen" as const }, solver: NO_SOLVER };
  let keep: string[] = [];
  let { result, plan } = await previewApply(options);
  if (plan && plan.conflicts.length > 0) {
    // What the person has kept as their own in the project is theirs here, too.
    const own = new Set((await projectionFile.read(projectRoot))?.content.receipts.flatMap(({ path, ownership }) => (ownership === "owned" ? [path] : [])));
    keep = plan.conflicts.flatMap(({ path }) => (own.has(path as never) ? [path] : []));
    if (keep.length > 0) ({ result, plan } = await previewApply({ ...options, choices: { keep } }));
  }
  if (result.status === "failed") throw new StudioError(result.error.code, result.error.details, { message: `The project's resources cannot be used as they are locked in the commit: ${result.error.message}`.slice(0, 500), cause: result });
  const { generationId } = await applyPlan({ ...options, ...(keep.length > 0 ? { choices: { keep } } : {}), planDigest: plan!.digest });
  return { lockDigest: result.lockDigest, generationId };
}

/** What would be lost with a work tree. */
export interface Work extends Changes {
  /** Commits that no branch, tag or other name holds. */
  commits: number;
  /** Repositories that somebody has filled inside. */
  repositories: string[];
}
export const NO_WORK: Work = { changed: [], untracked: [], ignored: [], commits: 0, repositories: [] };
export const hasWork = ({ changed, untracked, ignored, commits, repositories }: Work) => changed.length + untracked.length + ignored.length + commits + repositories.length > 0;

/** Folders that are repositories of their own, by what lies in them: Git names none of them for certain. The `.git` of the work tree itself is a file, and anything in a folder of that name was put there. */
async function repositoriesIn(root: string, folder = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await disk(readdir(join(root, folder), { withFileTypes: true }))) {
    if (entry.name.toLowerCase() === ".git") {
      if (folder !== "" || entry.isDirectory()) found.push(folder === "" ? "./" : folder);
    } else if (entry.isDirectory()) found.push(...await repositoriesIn(root, folder === "" ? entry.name : `${folder}/${entry.name}`));
  }
  return found;
}

/** Everything in a work tree that is nowhere else. What Studio itself put there, and nobody changed, is not work. When Git cannot say, that is an error and not nothing. `isHeld`: a result holds all files that Git does not ignore. */
export async function workIn(place: OwnPlace, isHeld = false): Promise<Work> {
  const { hasFolder, isKnown } = await stateOfTree(place);
  if (!hasFolder) return isKnown ? { ...NO_WORK, commits: await commitsOnlyInTree(place.repository, { GIT_DIR: ownDirectory(place), GIT_COMMON_DIR: place.repository }) } : NO_WORK;
  if (!isKnown) throw notKnown();
  const env = inTree(place);
  const receipts = new Map((await projectionFile.read(join(place.path, place.prefix)))?.content.receipts.map(({ path, digest }) => [`${place.prefix}${path}`, digest]));
  const isStudios = async (path: string) => {
    if (path.startsWith(`${place.prefix}.studio/`)) return true;
    const digest = receipts.get(path);
    return digest !== undefined && (await resolveInsideRoot(place.path, path).catch(() => null))?.type === "file" && blobDigest(await readFileInsideRoot(place.path, path, 0x7fffffff)) === digest;
  };
  const left = async (paths: readonly string[]) => {
    const found: string[] = [];
    for (const path of paths) if (!await isStudios(path)) found.push(path);
    return found;
  };
  const { changed, untracked, ignored } = await changesIn(place.path, true, env);
  // "H 100644 <name> 0\t<path>". Another letter than H: somebody told Git not to look at this file, so it says nothing of what became of it.
  const [hidden, repositories]: [string[], string[]] = [[], await repositoriesIn(place.path)];
  for (const entry of (await git(place.path, ["ls-files", "-z", "-v", "--stage"], undefined, undefined, env)).split("\0")) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (/^[a-zS] /.test(entry) && await isThere(join(place.path, path))) hidden.push(path);
    // Git looks at nothing below it, also when there is no repository.
    if (entry.startsWith("160000 ", 2) && (await disk(readdir(join(place.path, path)).catch((error: unknown) => { if (["ENOENT", "ENOTDIR"].includes(codeOf(error))) return []; throw error; }))).length > 0) repositories.push(path);
  }
  return { changed: isHeld ? [] : await left([...new Set([...changed, ...hidden])]), untracked: isHeld ? [] : await left(untracked), ignored: await left(ignored), commits: await commitsOnlyInTree(place.path, env), repositories: [...new Set(repositories)] };
}

/**
 * Takes a work tree away, and its branch, too, unless that has commits of its
 * own. With work in it nothing happens unless `isDiscarded`, and the answer says
 * which. `wasNeverMade`: it may be the half of one, in which nobody was ever let.
 * What was looked at is moved aside in one step, and only then deleted.
 */
export async function removeTree(studioRoot: string, named: TreePlace, { isDiscarded, wasNeverMade, isHeld }: { isDiscarded: boolean; wasNeverMade: boolean; isHeld: (place: OwnPlace) => Promise<boolean> }): Promise<Work | null> {
  const place = await ownPlace(studioRoot, named);
  await assertNoGit(place);
  if (!isDiscarded && !(wasNeverMade && !(await stateOfTree(place)).isComplete)) {
    const work = await workIn(place, await isHeld(place));
    if (hasWork(work)) return work;
  }
  await clear(place);
  return null;
}
