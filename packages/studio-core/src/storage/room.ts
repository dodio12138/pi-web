import { statfsSync } from "node:fs";

/** SQLite takes half of this at once for the index of a journal, and Git a few blocks. */
const LEAST_BYTES = 64 * 1024;

/** Whether the disk of this folder has no room left to work in: for those who only say that something went wrong. */
export function isFull(folder: string): boolean {
  try {
    const { blocks, bavail, bsize } = statfsSync(folder);
    return blocks > 0 && bavail * bsize < LEAST_BYTES;
  } catch {
    return false;
  }
}
