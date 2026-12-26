// What stands in the work tree of an attempt, as one tree of Git (M4-ADR-0059):
// for making a result of it, and for proving later that it is still that result.
//
// The attempt's own index is not asked, because a command can hide files in it.
// Every file is read here and compared by its bytes. Git only converts what was
// changed, as it does for the person, and gives it back to prove that nothing
// is lost by that. No filter, hook or other program of the repository runs.

import { createHash } from "node:crypto";
import { type Stats, createReadStream } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, readlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { blobDigest } from "#protocol/digest.ts";
import { exclusionRule, holdsPrivateKey } from "#protocol/file-names.ts";
import { codeOf, disk } from "#storage/files.ts";
import { git, inParts, line, withoutFilters } from "#execution/git.ts";

/** Larger than what the usual servers for Git take. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
/** So many files are read at once. */
const TOGETHER = 16;

/**
 * Why a file cannot go into a result.
 * - `repository`: there is a repository of its own, whose files or commits Git would leave out.  - `privateKey`: it holds one.
 * - `tooLarge`: more than MAX_FILE_BYTES.  - `linkOutside`: a link that leads out of the work tree, or may.
 * - `unreadable`: nobody can read it, or its name.  - `notReversible`: Git would give back other bytes, as with line ends of two kinds.
 */
export type ProblemRule = "repository" | "privateKey" | "tooLarge" | "linkOutside" | "unreadable" | "notReversible";
export interface Problem { path: string; rule: ProblemRule }

export interface Content {
  /** Git's name of all of it. Null when there are problems, or nothing was to be written. */
  tree: string | null;
  problems: Problem[];
  /** Not as in the commit that it was compared with. */
  different: string[];
  /** Those of them that the commit does not have. */
  added: string[];
  /** Files that are written like programs: their first line says what runs them, or that an editor does. */
  scripts: string[];
  /** Studio put them there, nobody changed them, and Git does not hold them. */
  studio: string[];
  /** The same, but they are not there any more. */
  studioGone: string[];
  /** Files of the system, such as .DS_Store. */
  system: string[];
  /** Submodules in which there is something. Git holds which commit they are at, and nobody looks at what was changed in them. */
  submodules: string[];
  /** A sparse checkout has left them out, so they are as in the commit. */
  notHere: string[];
  /** Git ignores them. One that ends with "/" stands for all below it. */
  ignored: string[];
}

export interface ContentOptions {
  /** The work tree, and whose it is: see `treeEnvironment`. */
  path: string;
  env: Record<string, string>;
  /** Where in it the project is. */
  prefix: string;
  /** What to compare with. */
  commit: string;
  isSparse: boolean;
  /** Files that were otherwise than in the commit before anybody began, with the digests of their bytes then. */
  known: Readonly<Record<string, string>>;
  /** Without it nothing is written into the repository, not even content that nothing names. */
  isWritten?: boolean;
}

interface Found { kind: "file" | "link" | "folder"; id: string; isExecutable: boolean; digest: string; isScript: boolean; problem: ProblemRule | null }

/** Git's own name of these bytes, without any conversion. `size`: of the names in this repository. */
const hashOf = (byteLength: number, size: number) => createHash(size > 40 ? "sha256" : "sha1").update(`blob ${byteLength}\0`);
const objectId = (bytes: Uint8Array, size: number) => hashOf(bytes.byteLength, size).update(bytes).digest("hex");
/** What an operating system, or Godot when somebody opens the project, runs. */
const isScript = (bytes: Buffer) => /^(?:\ufeff)?(?:#!|@tool\b)/.test(bytes.subarray(0, 16).toString("utf8"));

/** Whether a link leads out of the tree, as its words say and as the disk does. After a name, ".." can lead anywhere. */
async function leadsOut(root: string, path: string, target: string): Promise<boolean> {
  const [, up, rest] = /^((?:\.\.?(?:\/|$))*)([^]*)$/.exec(target)!;
  const depth = path.split("/").length - 1;
  if (target.startsWith("/") || up.split("/").filter((part) => part === "..").length > depth || rest.split("/").includes("..")) return true;
  const real = await realpath(join(root, path)).catch(() => null);
  const below = real === null ? "" : relative(await realpath(root), real);
  return below === ".." || below.startsWith(`..${sep}`) || below.startsWith("/");
}

/** One place on the disk, never by way of a link. Null when nothing is there. */
async function look(root: string, path: string, idSize: number, folders: Map<string, Promise<boolean>>): Promise<Found | null> {
  const isFolder = (folder: string): Promise<boolean> => {
    if (folder === ".") return Promise.resolve(true);
    if (!folders.has(folder)) folders.set(folder, isFolder(dirname(folder)).then(async (isThere) => isThere && (await lstat(join(root, folder)).catch(() => null))?.isDirectory() === true));
    return folders.get(folder)!;
  };
  const nothing = { id: "", isExecutable: false, digest: "", isScript: false };
  if (!await isFolder(dirname(path))) return null;
  const absolute = join(root, path);
  try {
    const stat: Stats = await lstat(absolute);
    if (stat.isDirectory()) return { ...nothing, kind: "folder", problem: null };
    if (stat.isSymbolicLink()) {
      const target = await readlink(absolute);
      const bytes = Buffer.from(target);
      return { ...nothing, kind: "link", id: objectId(bytes, idSize), digest: blobDigest(bytes), problem: await leadsOut(root, path, target) ? "linkOutside" : null };
    }
    if (!stat.isFile()) return { ...nothing, kind: "file", problem: "unreadable" };
    const isExecutable = (stat.mode & 0o100) !== 0;
    if (stat.size > MAX_FILE_BYTES) {
      // It may have been there before, and then nobody has to change that.
      const hash = hashOf(stat.size, idSize);
      for await (const chunk of createReadStream(absolute)) hash.update(chunk as Buffer);
      return { ...nothing, kind: "file", id: hash.digest("hex"), isExecutable, problem: "tooLarge" };
    }
    const bytes = await readFile(absolute);
    return { kind: "file", id: objectId(bytes, idSize), isExecutable, digest: blobDigest(bytes), isScript: isScript(bytes), problem: holdsPrivateKey(bytes) ? "privateKey" : null };
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (["EACCES", "EPERM", "ELOOP", "EINVAL"].includes(code)) return { ...nothing, kind: "file", problem: "unreadable" };
    throw error;
  }
}
async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  for (let first = 0; first < items.length; first += TOGETHER) await Promise.all(items.slice(first, first + TOGETHER).map(work));
}

/** What Git passes over without a word: folders that nobody may look into, and repositories of their own, also over files that it knows. Ignored folders are not looked at, and neither are submodules. */
async function passedOver(root: string, without: ReadonlySet<string>): Promise<{ closed: string[]; repositories: string[] }> {
  const [closed, repositories]: string[][] = [[], []];
  const visit = async (folder: string): Promise<void> => {
    const entries = await disk(readdir(join(root, folder), { withFileTypes: true }).catch((error: unknown) => {
      if (!["EACCES", "EPERM"].includes(codeOf(error))) throw error;
      closed.push(folder);
      return [];
    }));
    for (const entry of entries) {
      const path = `${folder}${entry.name}`;
      // That of the work tree itself is a file.
      if (entry.name.toLowerCase() === ".git") {
        if (folder !== "" || entry.isDirectory()) repositories.push(folder || "./");
      } else if (entry.isDirectory() && !without.has(`${path}/`)) await visit(`${path}/`);
    }
  };
  await visit("");
  return { closed, repositories };
}

export async function readContent({ path: root, env: tree, prefix, commit, isSparse, known, isWritten = true }: ContentOptions): Promise<Content> {
  // Outside of the repository, and of nobody else: what a Git that goes on alone still writes there harms nobody.
  const place = await disk(mkdtemp(join(tmpdir(), "studio-content-")));
  try {
    // For every command here: Git looks once more at files that are as new as its index, and would ask a filter about them.
    const own = { ...tree, GIT_INDEX_FILE: join(place, "index"), ...await withoutFilters(root, tree, [["core.symlinks", "true"], ["core.safecrlf", "false"]]) };
    const ask = async (args: readonly string[], input?: string, env: Record<string, string> = own) => git(root, args, input, undefined, env);
    const listed = async (...args: string[]) => inParts(await ask(["ls-files", "-z", ...args]));
    await ask(["read-tree", commit]);
    const staged = async () => new Map((await listed("--stage")).map((entry) => [entry.slice(entry.indexOf("\t") + 1), { mode: entry.slice(0, 6), id: entry.slice(7, entry.indexOf(" ", 7)) }]));
    const [before, others, ignoredPaths] = [await staged(), await listed("--others", "--exclude-standard"), await listed("--others", "--ignored", "--exclude-standard", "--directory")];
    // Of the attempt's index only this is taken, where the person's own folder has only a part of the files, too.
    const leftOut = new Set(isSparse ? inParts(await ask(["ls-files", "-z", "-t"], undefined, tree)).filter((entry) => entry.startsWith("S ")).map((entry) => entry.slice(2)) : []);
    const isStudios = (path: string) => path.startsWith(`${prefix}.studio/`);
    const found: Content = { tree: null, problems: [], different: [], added: [], scripts: [], studio: [], studioGone: [], system: [], submodules: [], notHere: [], ignored: ignoredPaths.filter((path) => !isStudios(path)).sort() };
    const refuse = (path: string, rule: ProblemRule) => { if (!found.problems.some((one) => one.path === path)) found.problems.push({ path, rule }); };

    const idSize = commit.length;
    const folders = new Map<string, Promise<boolean>>();
    const seen = new Map<string, Found | null>();
    const readAll = (paths: readonly string[]) => each(paths, async (path) => { seen.set(path, await disk(look(root, path, idSize, folders))); });
    await readAll([...before.keys()]);
    const news = others.filter((path) => {
      if (path.endsWith("/")) refuse(path, "repository");
      else if (exclusionRule(basename(path)) === "exclude.systemFile") found.system.push(path);
      else if (!isStudios(path)) return true;
      return false;
    });
    await readAll(news);
    const modules = [...before].flatMap(([path, { mode }]) => (mode === "160000" ? [`${path}/`] : []));
    const passed = await passedOver(root, new Set([...ignoredPaths, ...modules, `${prefix}.studio/`]));
    for (const path of passed.repositories) refuse(path, "repository");
    for (const path of passed.closed) refuse(path, "unreadable");
    // On some disks every file looks as if it could be run. Then nothing is known of any.
    const hasModes = [...seen.values()].some((one) => one?.kind === "file" && one.problem === null && !one.isExecutable);

    const [gone, candidates]: [string[], string[]] = [[], []];
    for (const [path, { mode, id }] of before) {
      const now = seen.get(path)!;
      if (now?.isScript) found.scripts.push(path);
      if (mode === "160000") {
        // Only a Git of its own could say what is in there, with whatever settings that repository has.
        if (now?.kind === "folder" && (await disk(readdir(join(root, path)))).length > 0) found.submodules.push(path);
        else if (now && now.kind !== "folder") candidates.push(path);
      } else if (now === null || now.kind === "folder") {
        if (now === null && leftOut.has(path)) found.notHere.push(path);
        else gone.push(path);
      } else {
        const isSameKind = now.kind === "link" ? mode === "120000" : mode.startsWith("100") && (!hasModes || now.isExecutable === (mode === "100755"));
        if (!isSameKind || (now.id !== id && now.digest !== known[path])) candidates.push(path);
      }
    }
    for (const path of news) {
      const now = seen.get(path);
      if (now?.isScript) found.scripts.push(path);
      if (now?.problem === null && now.digest === known[path]) found.studio.push(path);
      // A name that cannot be read is not found under what was read of it.
      else if (!now) refuse(path, "unreadable");
      else candidates.push(path);
    }
    for (const path of Object.keys(known)) if (!before.has(path) && await look(root, path, idSize, folders) === null) found.studioGone.push(path);
    for (const path of candidates) {
      const problem = path.includes("\ufffd") ? "unreadable" : seen.get(path)!.problem;
      if (problem) refuse(path, problem);
    }
    found.different = [...gone, ...candidates];
    found.added = candidates.filter((path) => !before.has(path)).sort();
    if (!isWritten || found.problems.length > 0) return { ...found, problems: byPath(found.problems), different: found.different.sort() };

    const change = (args: readonly string[], paths: readonly string[]) => (paths.length > 0 ? ask(["-c", `core.fileMode=${hasModes}`, ...args], paths.map((path) => `${path}\0`).join("")) : "");
    await change(["update-index", "--force-remove", "-z", "--stdin"], gone);
    await change(["update-index", "--add", "--replace", "-z", "--stdin"], candidates);
    const after = await staged();
    // Git has other bytes for these than stand here. A checkout has to give back exactly these.
    const converted = candidates.filter((path) => seen.get(path)!.kind === "file" && after.get(path)?.id !== seen.get(path)!.id);
    await change(["checkout-index", `--prefix=${join(place, "back")}/`, "-z", "--stdin"], converted);
    await each(converted, async (path) => {
      const back = await readFile(join(place, "back", path)).catch(() => null);
      if (!back || blobDigest(back) !== seen.get(path)!.digest) refuse(path, "notReversible");
    });
    found.different = [...gone, ...candidates.filter((path) => { const [old, now] = [before.get(path), after.get(path)]; return old?.id !== now?.id || old?.mode !== now?.mode; })].sort();
    if (found.problems.length === 0) found.tree = line(await ask(["write-tree"]));
    return { ...found, problems: byPath(found.problems) };
  } finally {
    await rm(place, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
const byPath = (problems: Problem[]) => problems.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

/** The bytes of these files as they are now, for `known`. */
export async function digestsOf(root: string, paths: readonly string[]): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  await each(paths, async (path) => {
    const now = await disk(look(root, path, 40, new Map()));
    if (now && now.digest !== "") found[path] = now.digest;
  });
  return found;
}
