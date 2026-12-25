import { statSync } from "node:fs";
import { dirname, join } from "node:path";

function isSameFile(a: string, b: string): boolean {
  const [one, other] = [a, b].map((path) => statSync(path, { throwIfNoEntry: false }));
  return one !== undefined && other !== undefined && one.dev === other.dev && one.ino === other.ino;
}

/**
 * Whether this is the write lock of a project of Studio,
 * `.studio/write-lock.sqlite`, by whatever spelling. No code of this process
 * may open that file: when a process closes any handle of a file, POSIX takes
 * away all locks it has on it, and an apply that runs here would lose its own
 * (M2-ADR-0030). Give it a path without links. Other processes, such as git,
 * may read it.
 */
export function isStudioLockFile(path: string): boolean {
  // Compared as files, since a disk that ignores case also takes other letters for these.
  try {
    const directory = dirname(path);
    return isSameFile(path, join(directory, "write-lock.sqlite")) && isSameFile(directory, join(dirname(directory), ".studio"));
  } catch {
    return false;
  }
}
