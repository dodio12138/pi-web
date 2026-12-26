// What Git itself would make of a folder, in a repository that knows nothing of Studio.
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gitIn } from "./applied-projects.mjs";

/** Git's name of all files of `folder`, but for `without`, with the attributes and ignore rules that are in there. */
export function treeOf(folder, place, without = []) {
  const copy = mkdtempSync(join(place, "oracle-"));
  try {
    cpSync(folder, join(copy, "files"), { recursive: true, verbatimSymlinks: true, filter: (path) => path !== join(folder, ".git") && !without.includes(path.slice(folder.length + 1)) });
    const git = gitIn(join(copy, "files"), join(place, "home"));
    git("init", "--quiet");
    git("add", "--all");
    return git("write-tree").trim();
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
