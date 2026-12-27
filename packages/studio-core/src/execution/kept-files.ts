// The files that a person may keep something of (M5-ADR-0070): those in the
// project's folder, with what Git knows about them, and those of a result that
// was accepted, whatever stands in the folder by now. Nothing is changed in either.

import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { StudioError } from "#protocol/errors.ts";
import { exclusionRule } from "#protocol/file-names.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { assertReader, hidden } from "#registry/projects.ts";
import { codeOf, disk, statOrNull } from "#storage/files.ts";
import { attemptFor } from "#execution/attempt-records.ts";
import type { AttemptRequest } from "#execution/attempts.ts";
import { keptExecution } from "#execution/database.ts";
import { changesIn, commitOf, git, inParts, repositoryOf, tryGit, withSettings, withoutFilters } from "#execution/git.ts";
import { type RecordedResult, decisionsOf, repositoryWith, resultsOf } from "#execution/result-records.ts";
import { taskFor } from "#execution/tasks.ts";

/** One name in a folder. */
export interface ListedEntry {
  name: string;
  kind: "folder" | "file" | "other";
  sizeBytes: number | null;
  /** Git ignores it. */
  isIgnored: boolean;
  /** The result made it or changed something in it. */
  isChanged: boolean;
}
/** What `lookAtFiles` and `publishFiles` need to know, apart from what was picked. */
export interface FilesPlace {
  root: string;
  folder: string;
  commit: string | null;
  uncommitted: string[];
  ignored: string[];
  result?: { taskId: string; attemptId: string; digest: string };
}

const byName = (entries: ListedEntry[]) => entries.sort((a, b) => Number(b.kind === "folder") - Number(a.kind === "folder") || a.name.localeCompare(b.name, "en"));
const withoutSlash = (path: string) => path.replace(/\/$/, "");

/** A project need not be in Git, and nobody needs Git to keep something of it. */
const orWithoutGit = async <T>(work: Promise<T>, otherwise: T): Promise<T> => work.catch((error: unknown) => {
  if (error instanceof StudioError && (error.code === "DIRTY_CONFLICT" || error.code === "UNSUPPORTED_CAPABILITY")) return otherwise;
  throw error;
});

/** What Git knows of the project's own files below this folder; empty is all of it. */
export async function projectPlace(root: string, below: string): Promise<FilesPlace> {
  const none: FilesPlace = { root, folder: basename(root), commit: null, uncommitted: [], ignored: [] };
  return orWithoutGit((async () => {
    const { prefix } = await repositoryOf(root);
    const { changed, untracked, ignored } = await changesIn(root, false, {}, `${prefix}${below}` === "" ? [] : [withoutSlash(`${prefix}${below}`)]);
    const own = (paths: string[]) => paths.flatMap((path) => (path.startsWith(prefix) ? [withoutSlash(path.slice(prefix.length))] : withoutSlash(path) === withoutSlash(prefix) ? [below] : []));
    return { ...none, commit: await commitOf(root, "HEAD"), uncommitted: own([...changed, ...untracked, ...ignored]), ignored: own(ignored).filter((path) => path !== "") };
  })(), none);
}

/** What stands in a folder of the project. Without what never goes into a library. */
export async function listProjectFolder(root: string, folder: string): Promise<ListedEntry[]> {
  let absolute = root;
  if (folder !== "") {
    if (folder.split("/").some((name) => exclusionRule(name) !== null)) throw hidden();
    const found = await resolveInsideRoot(root, folder);
    if (found.type !== "directory") throw hidden();
    absolute = found.absolutePath;
  }
  const names = (await disk(readdir(absolute))).filter((name) => exclusionRule(name) === null);
  const entries: ListedEntry[] = [];
  for (const name of names) {
    const stat = await statOrNull(join(absolute, name)).catch((error: unknown) => { if (["EACCES", "EPERM"].includes(codeOf(error))) return null; throw error; });
    if (stat) entries.push({ name, kind: stat.isDirectory() ? "folder" : stat.isFile() ? "file" : "other", sizeBytes: stat.isFile() ? Number(stat.size) : null, isIgnored: false, isChanged: false });
  }
  const { code, stdout } = await tryGit(absolute, ["check-ignore", "-z", "--stdin"], names.map((name) => `./${name}\0`).join("")).catch(() => ({ code: null, stdout: "" }));
  const ignored = new Set(code === 0 ? inParts(stdout).map((path) => path.slice(2)) : []);
  return byName(entries.map((entry) => ({ ...entry, isIgnored: ignored.has(entry.name) })));
}

interface Accepted { result: RecordedResult; directory: string; title: string }
async function acceptedResult({ studioRoot, projectId, attemptId }: AttemptRequest): Promise<Accepted> {
  await assertReader(studioRoot, projectId);
  const found = await keptExecution.read(studioRoot, (handle) => {
    const { place, attempt } = attemptFor(handle, attemptId, projectId);
    if (!attempt) throw hidden();
    const { task } = taskFor(handle, attempt.taskId, projectId);
    // Of the last decision: what was accepted once and sent back since is no result to build on.
    const last = decisionsOf(handle, task.taskId).at(-1);
    const result = last?.decision === "accepted" && last.attemptId === attemptId ? resultsOf(handle, attemptId).find(({ resultId }) => resultId === last.resultId) : undefined;
    return { place, result, title: task.content.title };
  });
  if (!found) throw hidden();
  const { place, result, title } = found;
  if (!result) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "result.notAccepted" }] }, { message: "This result was not accepted." });
  return { result, title, directory: await repositoryWith(studioRoot, place, result.commit) };
}
/** All of the project in the commit of the result. */
async function filesIn({ result: { commit, prefix }, directory }: Accepted): Promise<{ mode: string; path: string; sizeBytes: number | null }[]> {
  const tree = prefix === "" ? `${commit}^{tree}` : `${commit}:${withoutSlash(prefix)}`;
  return inParts(await git(directory, ["ls-tree", "-r", "-l", "-z", "--full-tree", tree])).map((entry) => {
    const [mode, , , size] = entry.slice(0, entry.indexOf("\t")).split(/ +/);
    return { mode, path: entry.slice(entry.indexOf("\t") + 1), sizeBytes: size === "-" ? null : Number(size) };
  });
}
const changedIn = ({ result: { prefix, changes } }: Accepted) => changes.flatMap(({ path, after }) => (after && path.startsWith(prefix) ? [path.slice(prefix.length)] : []));

/** The same of an accepted result, and what it has made or changed. */
export async function listResultFolder(of: AttemptRequest, folder: string): Promise<{ entries: ListedEntry[]; changed: string[]; title: string }> {
  const accepted = await acceptedResult(of);
  const start = folder === "" ? "" : `${folder}/`;
  const changed = changedIn(accepted);
  const touched = new Set(changed.flatMap((path) => path.split("/").map((_name, at, names) => names.slice(0, at + 1).join("/"))));
  const entries = new Map<string, ListedEntry>();
  for (const { mode, path, sizeBytes } of await filesIn(accepted)) {
    if (!path.startsWith(start)) continue;
    const [name, ...rest] = path.slice(start.length).split("/");
    if (exclusionRule(name) !== null || entries.has(name)) continue;
    const isFolder = rest.length > 0;
    entries.set(name, { name, kind: isFolder ? "folder" : mode.startsWith("100") ? "file" : "other", sizeBytes: isFolder ? null : sizeBytes, isIgnored: false, isChanged: touched.has(`${start}${name}`) });
  }
  if (folder !== "" && entries.size === 0) throw hidden();
  return { entries: byName([...entries.values()]), changed, title: accepted.title };
}

/**
 * Puts these files of an accepted result, as Git gives them back, into a folder
 * that is nobody else's and is gone when `work` is done.
 */
export async function withResultFiles<T>({ folder, paths, ...of }: AttemptRequest & { folder: string; paths: readonly string[] }, work: (place: FilesPlace) => Promise<T>): Promise<T> {
  const accepted = await acceptedResult(of);
  const { result, directory } = accepted;
  const wanted = (await filesIn(accepted)).flatMap(({ path }) => (paths.some((one) => path === one || path.startsWith(`${one}/`)) ? [path] : []));
  const own = await disk(mkdtemp(join(await realpath(tmpdir()), "studio-keep-")));
  try {
    const root = join(own, "files");
    await disk(mkdir(root));
    // No filter runs, and nothing is written into the repository: neither its index nor its settings.
    const place = { GIT_DIR: directory, GIT_WORK_TREE: root, GIT_INDEX_FILE: join(own, "index") };
    const env = { ...place, ...await withoutFilters(directory, place, [["core.symlinks", "true"]]) };
    await git(root, ["read-tree", result.prefix === "" ? result.commit : `${result.commit}:${withoutSlash(result.prefix)}`], undefined, undefined, env);
    await git(root, ["checkout-index", `--prefix=${root}/`, "-z", "--stdin"], wanted.map((path) => `${path}\0`).join(""), undefined, env);
    return await work({ root, folder, commit: result.commit, uncommitted: [], ignored: [], result: { taskId: result.taskId, attemptId: result.attemptId, digest: result.digest } });
  } finally {
    await rm(own, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

/** Most of one file that anybody reads line by line. */
export const MAX_COMPARED_BYTES = 256 * 1024;
/** What is another between two texts, as Git writes it. Null when there is no Git. */
export async function patchBetween(before: Uint8Array, after: Uint8Array): Promise<string | null> {
  const own = await disk(mkdtemp(join(await realpath(tmpdir()), "studio-keep-")));
  try {
    await disk(Promise.all([writeFile(join(own, "a"), before), writeFile(join(own, "b"), after)]));
    const { code, stdout } = await orWithoutGit(tryGit(own, ["diff", "--no-index", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=3", "--", "a", "b"], undefined, undefined, withSettings([["core.quotePath", "false"]])), { code: null, stdout: "", stderr: "" });
    // One is the answer that they differ.
    return code === 0 || code === 1 ? stdout.slice(stdout.search(/^@@/m) < 0 ? stdout.length : stdout.search(/^@@/m)) : null;
  } finally {
    await rm(own, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
