// Git as Studio uses it (M4-ADR-0050): how it is started, and what there is in a
// person's repository before an attempt begins. Reading changes nothing there,
// not even Git's index, and no program that the repository names is run. A command
// of an agent may have changed what it names, and the `.git` file of a work tree,
// so Git is told where that belongs instead of finding out (M4-ADR-0058).

import { access, constants, lstat, readFile, readdir, readlink, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { blobDigest } from "#protocol/digest.ts";
import { parseYamlDocument } from "#protocol/document.ts";
import { StudioError } from "#protocol/errors.ts";
import type { StudioId } from "#protocol/ids.ts";
import type { BlobDigest } from "#protocol/schema/common.ts";
import { LOCK_FILE, readManifestFile } from "#project/files.ts";
import { PROJECT_FILE } from "#registry/projects.ts";
import { codeOf, statOrNull } from "#storage/files.ts";
import { type ProgramResult, run } from "#execution/programs.ts";

const LOOKING_MS = 120_000;
const MAKING_MS = 30 * 60_000;
/** `git check-attr --source` came with it. */
const OLDEST_GIT = [2, 40];

/** Hooks and the file monitor are programs that a repository names. LFS would fetch over the network, so its files stay the pointers that Git holds. */
const SETTINGS = [
  "core.hooksPath=/dev/null", "core.fsmonitor=false", "gc.auto=0", "maintenance.auto=false", "worktree.useRelativePaths=false",
  "filter.lfs.smudge=", "filter.lfs.clean=", "filter.lfs.process=", "filter.lfs.required=false",
].flatMap((setting) => ["-c", setting]);

/** Not what a Git around this process said about another repository, but where the person's settings are. */
function environment(): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") || ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"].includes(name));
  return { ...Object.fromEntries(kept), LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" } as unknown as NodeJS.ProcessEnv;
}

/** Runs Git, whatever it ends with. */
const tryGit = (cwd: string, args: readonly string[], input?: string, timeoutMs = LOOKING_MS, more: Record<string, string> = {}): Promise<ProgramResult> => run("git", [...SETTINGS, ...args], { cwd, env: { ...environment(), ...more }, input, timeoutMs });

/** Runs Git and gives what it printed. A failure's own words are for local logs only: they name paths. */
export async function git(cwd: string, args: readonly string[], input?: string, timeoutMs?: number, more?: Record<string, string>): Promise<string> {
  const { code, stdout, stderr } = await tryGit(cwd, args, input, timeoutMs, more);
  if (code === 0) return stdout;
  const reason = /No space left on device/.test(stderr) ? "storageFull" : "unreachable";
  throw new StudioError("SOURCE_UNAVAILABLE", { reason }, { message: `Git could not do its part${code === null ? " in time" : ""} (git ${args[args[0] === "-C" ? 2 : 0]}).`, cause: new Error(`${code}: ${stderr}`) });
}
/** For what may take as long as writing all files of a project. Its command line names the folder, so that it can be found if it goes on alone. */
export const gitThatWrites = (folder: string, args: readonly string[]) => git(folder, ["-C", folder, ...args], undefined, MAKING_MS);

const line = (text: string) => text.replace(/\n$/, "");
const inParts = (text: string) => text.split("\0").filter((part) => part !== "");

/** What keeps an attempt from having a work tree here, in words. */
const REFUSALS = {
  "repository.none": "The project is not in a Git repository. An attempt works in a Git work tree of its own, so begin with: git init, and a first commit.",
  "repository.unreadable": "Git does not work in this project's folder. Look at what this says there: git status",
  "repository.lineBreak": "The name of a folder on the way to this project has a line break in it, so what Git says about it cannot be read. Rename that folder first.",
  "repository.noCommit": "There is no such commit, or none at all yet. An attempt starts from a commit, so make one first.",
  "repository.projectNotCommitted": "The commit does not hold this project's project.yaml, so the work tree would not be this project. Commit it first.",
  "repository.notLocked": "In the commit, project.yaml names resources, but there is no project.lock.yaml. Resolve and apply the project, and commit both files.",
  "repository.filter": "Files of the commit go through a program of this repository's settings (a Git filter) before they are written. Studio does not run such programs, and without them the files would be others.",
  "branch.nameTaken": "There is a branch with the name studio, so Git cannot have one below studio/. Rename it first.",
  "place.notFree": "The folder for the work trees, beside the repository, is a file or a link, or cannot be written to.",
} as const;
export const refusal = (rule: keyof typeof REFUSALS, cause?: unknown) => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule }] }, { message: REFUSALS[rule], cause });

async function assertVersion(root: string): Promise<string> {
  const [, version, ...numbers] = /^git version ((\d+)\.(\d+)\S*)/.exec(await git(root, ["version"])) ?? [];
  const [major, minor] = numbers.map(Number);
  if (!version || major < OLDEST_GIT[0] || (major === OLDEST_GIT[0] && minor < OLDEST_GIT[1])) {
    throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "git.version" }, { message: `This needs Git ${OLDEST_GIT.join(".")} or later.` });
  }
  return version;
}

export interface Changes {
  /** Tracked, and not as in the commit that is checked out. */
  changed: string[];
  untracked: string[];
  /** One that ends with "/" stands for all below it. */
  ignored: string[];
}
/** For Git in the work tree of an attempt: whose it is, whatever stands in its `.git` by now. */
export const treeEnvironment = ({ path, own, common }: { path: string; own: string; common: string }): Record<string, string> => ({ GIT_DIR: own, GIT_WORK_TREE: path, GIT_COMMON_DIR: common });

/** Git compares a changed file by way of the filters that the settings name. Without their programs it compares the bytes themselves. */
async function withoutFilters(folder: string, env: Record<string, string>): Promise<Record<string, string>> {
  const { stdout } = await tryGit(folder, ["config", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"], undefined, undefined, env);
  const names = [...new Set(inParts(stdout))];
  return Object.fromEntries([["GIT_CONFIG_COUNT", String(names.length)], ...names.flatMap((name, at) => [[`GIT_CONFIG_KEY_${at}`, name], [`GIT_CONFIG_VALUE_${at}`, name.endsWith(".required") ? "false" : ""]])]);
}
/** Every file by its name. `all`: those below an ignored folder, too, instead of the folder. Git would ask a Git of its own about what is changed inside of a submodule, with the filters that are named there, so that is not looked at. */
export async function changesIn(folder: string, all = false, env: Record<string, string> = {}): Promise<Changes> {
  const found: Changes = { changed: [], untracked: [], ignored: [] };
  for (const entry of inParts(await git(folder, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty", `--ignored=${all ? "traditional" : "matching"}`], undefined, undefined, { ...env, ...await withoutFilters(folder, env) }))) {
    const kind = entry.startsWith("??") ? "untracked" : entry.startsWith("!!") ? "ignored" : "changed";
    found[kind].push(entry.slice(3));
  }
  return found;
}

export interface Repository {
  /** Git's own directory, which all work trees of the repository share. */
  directory: string;
  /** Where in a work tree the project is, with a "/" at the end, or empty. */
  prefix: string;
  /** The folder below which Studio makes its work trees. */
  place: string;
}

/** Where the repository of a project is. Pi Web puts its work trees at the same place, and knows by it where they belong. */
export async function repositoryOf(root: string): Promise<Repository> {
  const { code, stdout, stderr } = await tryGit(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--show-prefix"]);
  // It says the first words also of one whose `.git` leads nowhere.
  if (code !== 0) throw refusal(/not a git repository \(or any/i.test(stderr) ? "repository.none" : "repository.unreadable", new Error(stderr));
  const [top, directory, prefix, ...more] = stdout.split("\n");
  if (more.length !== 1) throw refusal("repository.lineBreak");
  // Beside the main one, also when the project is in another work tree. A submodule's directory is not in its folder.
  const main = basename(directory) === ".git" ? dirname(directory) : top;
  return { directory, prefix, place: `${main}-worktrees` };
}

/** What an attempt would start from, and what of the person's folder is not in it. */
export interface Basis extends Changes {
  commit: string;
  tree: string;
  /** The branch that the person is on; null when on none. */
  branch: string | null;
  manifestDigest: BlobDigest;
  /** Folders of other repositories, which stay empty. */
  submodules: string[];
  /** The person's own folder has only a part of the files, and so has the work tree. */
  isSparse: boolean;
  /** Files of Git LFS, which stay pointers. */
  lfsPointers: string[];
  /** Hooks of the repository that a checkout would run, and that Studio does not. */
  hooks: string[];
  git: string;
}

const HOOKS = ["post-checkout", "reference-transaction", "post-index-change"];
async function hooksOf(root: string): Promise<string[]> {
  // Without Studio's own setting for it.
  const { stdout } = await run("git", ["rev-parse", "--git-path", "hooks"], { cwd: root, env: environment(), timeoutMs: LOOKING_MS });
  const directory = resolve(root, line(stdout));
  const found = await Promise.all(HOOKS.map((name) => access(join(directory, name), constants.X_OK).then(() => [name], () => [])));
  return found.flat();
}

/** The files that go through each filter. */
async function filtered(root: string, commit: string, files: readonly string[]): Promise<Map<string, string[]>> {
  const parts = files.length === 0 ? [] : (await git(root, ["check-attr", `--source=${commit}`, "-z", "--stdin", "filter"], files.map((path) => `${path}\0`).join(""))).split("\0");
  const found = new Map<string, string[]>();
  for (let at = 0; at + 2 < parts.length; at += 3) {
    const name = parts[at + 2];
    if (!["unspecified", "unset", "set"].includes(name)) found.set(name, [...(found.get(name) ?? []), parts[at]]);
  }
  return found;
}

/** Looks at everything that decides whether an attempt can have a work tree, and refuses with words when it cannot. */
export async function basisOf(options: { studioRoot: string; projectId: StudioId<"project">; commit?: string }): Promise<{ repository: Repository; basis: Basis }> {
  const { project: { root, projectId } } = await readManifestFile(options);
  const [version, repository] = await Promise.all([assertVersion(root), repositoryOf(root)]);
  const { directory, prefix, place } = repository;
  const commit = await commitOf(root, options.commit ?? "HEAD");
  if (!commit) throw refusal("repository.noCommit");
  const [tree, head, manifest, lock, files, branches, changes, hooks, sparse] = await Promise.all([
    commitTree(root, commit), tryGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]), tryGit(root, ["cat-file", "blob", `${commit}:${prefix}${PROJECT_FILE}`]), tryGit(root, ["cat-file", "-e", `${commit}:${prefix}${LOCK_FILE}`]),
    git(root, ["ls-tree", "-r", "-z", "--full-tree", commit]), git(directory, ["for-each-ref", "--format=%(refname)", "refs/heads"]), changesIn(root), hooksOf(root), tryGit(root, ["config", "--type=bool", "--get", "core.sparseCheckout"]),
  ]);

  if (manifest.code !== 0) throw refusal("repository.projectNotCommitted");
  const bytes = Buffer.from(manifest.stdout, "utf8");
  const { projectId: committed, bindings } = parseYamlDocument("ProjectManifest", bytes);
  if (committed !== projectId) throw refusal("repository.projectNotCommitted");
  if (bindings.length > 0 && lock.code !== 0) throw refusal("repository.notLocked");

  const entries = inParts(files).map((entry) => ({ mode: entry.slice(0, 6), path: entry.slice(entry.indexOf("\t") + 1) }));
  const filters = await filtered(root, commit, entries.filter(({ mode }) => mode.startsWith("100")).map(({ path }) => path));
  for (const name of filters.keys()) {
    // One that nobody has set up does nothing, for the person neither.
    if (name !== "lfs" && (await tryGit(root, ["config", "--get-regexp", `^filter\\.${name.replace(/[^\w-]/g, ".")}\\.(smudge|process|required)$`])).code === 0) throw refusal("repository.filter");
  }
  if (/^refs\/heads\/studio$/im.test(branches)) throw refusal("branch.nameTaken");
  const stat = await statOrNull(place).catch(() => null);
  if (stat && !stat.isDirectory()) throw refusal("place.notFree");
  await access(stat ? place : dirname(place), constants.W_OK).catch((error: unknown) => { throw refusal("place.notFree", error); });

  // What Studio itself keeps in the project's folder is no work of anybody's.
  const [untracked, ignored] = [changes.untracked, changes.ignored].map((paths) => paths.filter((path) => !path.startsWith(`${prefix}.studio/`)));
  return {
    repository,
    basis: {
      commit, tree, branch: head.code === 0 ? line(head.stdout) : null, manifestDigest: blobDigest(bytes), changed: changes.changed, untracked, ignored,
      submodules: entries.filter(({ mode }) => mode === "160000").map(({ path }) => path), lfsPointers: filters.get("lfs") ?? [], hooks, isSparse: line(sparse.stdout) === "true", git: version,
    },
  };
}
const commitTree = async (root: string, commit: string) => line(await git(root, ["rev-parse", "--verify", `${commit}^{tree}`]));

export interface ListedTree {
  path: string;
  /** Null when no branch is checked out there. */
  branch: string | null;
  /** Why it is locked; null when it is not. */
  reason: string | null;
}
/** The work trees that Git knows of a repository, also those whose folder is gone. */
export async function treesOf(directory: string): Promise<ListedTree[]> {
  const trees: ListedTree[] = [];
  for (const part of inParts(await git(directory, ["worktree", "list", "--porcelain", "-z"]))) {
    const [name, value] = [part.split(" ", 1)[0], part.slice(part.indexOf(" ") + 1)];
    if (name === "worktree") trees.push({ path: value, branch: null, reason: null });
    else if (name === "branch") trees.at(-1)!.branch = value.replace(/^refs\/heads\//, "");
    else if (name === "locked") trees.at(-1)!.reason = part === name ? "" : value;
  }
  return trees;
}

/** Whether Git has this name for something, as a commit. */
export async function commitOf(folder: string, name: string): Promise<string | null> {
  const { code, stdout } = await tryGit(folder, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]);
  return code === 0 ? line(stdout) : null;
}

/** Each work tree has its own of these, and they go with it. */
const OWN_REFS = ["refs/worktree/*", "refs/bisect/*", "refs/rewritten/*"];
const SHARED_REFS = [...OWN_REFS.map((names) => `--exclude=${names}`), "--glob=refs/*"];
const count = async (folder: string, args: readonly string[], env?: Record<string, string>) => Number(await git(folder, ["rev-list", "--count", ...args, ...SHARED_REFS, "--"], undefined, undefined, env));
/** How many commits would be lost with this branch. */
export const commitsOnlyInBranch = (directory: string, ref: string) => count(directory, [ref, "--not", `--exclude=${ref}`]);
/** How many commits would be lost with a work tree: what is checked out there and what only it has a name for, but no branch, tag or other name of the repository. */
export const commitsOnlyInTree = (folder: string, env: Record<string, string>) => count(folder, ["HEAD", ...OWN_REFS.map((names) => `--glob=${names}`), "--not"], env);

/** One file as it is, without waiting for what is none. */
async function fingerprint(path: string): Promise<string | null> {
  try {
    const found = await lstat(path);
    const [target, real] = found.isSymbolicLink() ? [await readlink(path), await stat(path).catch(() => null)] : ["", found];
    return `${target} ${real?.mode} ${real?.isFile() ? blobDigest(await readFile(path)) : ""}`;
  } catch (error) {
    return codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR" ? null : "unreadable";
  }
}
/**
 * What a person's repository runs, and where its names point: settings, hooks,
 * branches, tags and the stash. Every work tree reaches these. `branch` is the
 * attempt's own and left out, and so are the person's files and index.
 */
export async function repositoryState(directory: string, branch: string): Promise<ReadonlyMap<string, string>> {
  const found = new Map<string, string>();
  const below = (folder: string) => readdir(join(directory, folder)).then((names) => names.map((name) => `${folder}/${name}`), () => []);
  const trees = (await below("worktrees")).flatMap((tree) => ["gitdir", "commondir", "config.worktree"].map((name) => `${tree}/${name}`));
  for (const name of ["HEAD", "config", "config.worktree", "info/attributes", "info/exclude", "objects/info/alternates", "hooks", ...await below("hooks"), ...trees]) {
    const print = await fingerprint(join(directory, name));
    if (print !== null) found.set(name, print);
  }
  const { code, stdout } = await tryGit(directory, ["for-each-ref", "--format=%(refname) %(objectname)"]);
  if (code !== 0) found.set("refs", "unreadable");
  for (const ref of stdout.split("\n")) {
    const [name, commit] = ref.split(" ");
    if (name && name !== `refs/heads/${branch}` && !name.startsWith("refs/worktree/")) found.set(name, commit);
  }
  return found;
}
export const changedNames = (before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] => [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name) !== after.get(name)).sort();
