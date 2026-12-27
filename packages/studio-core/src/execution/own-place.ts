// Where the work tree of an attempt may be (M6-ADR-0081). The database says
// where it is, and a database can come from outside: with a backup, or by hand.
// So before anything is run, written, moved or removed by what it says, the
// place is worked out again, from where the project is registered, and has to be
// the very same.

import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { StudioError } from "#protocol/errors.ts";
import { isId } from "#protocol/ids.ts";
import { rootsOf } from "#registry/projects.ts";
import { codeOf, fileError } from "#storage/files.ts";
import { type Repository, repositoryOf } from "#execution/git.ts";
import { type TreePlace, branchFor } from "#execution/work-tree.ts";

declare const proven: unique symbol;
/** One that Studio itself would have chosen. Only `ownPlace` gives one. */
export type OwnPlace = TreePlace & { readonly [proven]: true };

const notOurs = () => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "The database names a work tree that Studio would not have put there, so nothing was done with it. If you know the folder, look yourself." });

/** The path without links in the folders above. What is not there any more stays as it is written. */
async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(codeOf(error))) throw fileError(error);
    return dirname(path) === path ? path : join(await real(dirname(path)), basename(path));
  }
}
/** Also when somebody writes the letters of a folder in another way, where the disk does not tell them apart. */
async function isSame(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  const [one, other] = await Promise.all([a, b].map((path) => stat(path, { bigint: true }).catch(() => null)));
  return one && other ? one.dev === other.dev && one.ino === other.ino : await real(a) === await real(b);
}
const isLink = (path: string) => lstat(path).then((found) => found.isSymbolicLink(), (error: unknown) => { if (["ENOENT", "ENOTDIR"].includes(codeOf(error))) return false; throw fileError(error); });

/** Whether a project at `root` can have this place in its repository. */
const isBelow = (root: string, prefix: string) => prefix === "" || `${root}/`.endsWith(`/${prefix}`);
/** Where the repository was when the project was at `root`, and that is not there any more: by the names alone. */
function byNames(root: string, prefix: string): Pick<Repository, "directory" | "place"> | null {
  if (!isBelow(root, prefix)) return null;
  const top = prefix === "" ? root : root.slice(0, -prefix.length);
  return { directory: join(top, ".git"), place: `${top}-worktrees` };
}

/** The place itself, when it is what Studio would have chosen for this attempt where its project is, or was registered before. */
export async function ownPlace(studioRoot: string, place: TreePlace): Promise<OwnPlace> {
  const { attemptId, projectId, repository, path, prefix, branch } = place;
  if (!isId("attempt", attemptId) || branch !== branchFor(attemptId) || basename(path) !== attemptId) throw notOurs();
  const roots = await rootsOf(studioRoot, projectId);
  if (!roots.some((root) => isBelow(root, prefix))) throw notOurs();
  for (const root of roots) {
    const found = await repositoryOf(root).catch(() => byNames(root, prefix));
    if (!found || !await isSame(found.directory, repository) || !await isSame(found.place, dirname(path))) continue;
    // Whoever put a link there leads somewhere else with the same names.
    if (await isLink(dirname(path)) || await isLink(path)) throw notOurs();
    return place as OwnPlace;
  }
  throw notOurs();
}
