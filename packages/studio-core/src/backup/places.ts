// The folders that a person picks for a backup, and for a Studio that is put back (M6-ADR-0077).

import { access, readdir, realpath, statfs } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { StudioError, invalid, toStudioError } from "#protocol/errors.ts";
import { STUDIO_FILE } from "#backup/inventory.ts";
import { codeOf, fileError, statOrNull, sync } from "#storage/files.ts";

export const cancelled = () => new StudioError("CANCELLED", { reason: "requested" });
/** Throws CANCELLED once nobody wants it any more. */
export function goOn(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelled();
}
/** What was thrown, in public form; whatever it was, when it was to stop. */
export const publicError = (error: unknown, signal?: AbortSignal): StudioError => {
  if (signal?.aborted) return cancelled();
  return codeOf(error) && !(error instanceof StudioError) && typeof (error as NodeJS.ErrnoException).syscall === "string" ? fileError(error) : toStudioError(error);
};

/** An existing folder by its own path, without links in it. */
export async function folderAt(path: string): Promise<string> {
  const found = await realpath(resolve(path)).catch((cause: unknown) => { throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "This folder is not there, or cannot be read.", cause }); });
  if (!(await statOrNull(found))?.isDirectory()) throw invalid([{ pointer: "", rule: "file.notDirectory" }], "FolderPath");
  return found;
}

/** What is deleted later has to be gone from a Studio, and one copy inside of another would go with it. */
export async function assertOutsideStudio(folder: string): Promise<void> {
  for (let above = folder; ; above = dirname(above)) {
    if (await access(join(above, STUDIO_FILE)).then(() => true, () => false)) throw invalid([{ pointer: "", rule: "backup.insideStudio" }], "BackupPath");
    if (above === dirname(above)) return;
  }
}

/** Before anything is written. A disk that does not say how much room it has is tried. */
export async function assertRoom(folder: string, neededBytes: number): Promise<void> {
  const disk = await statfs(folder).catch(() => null);
  if (disk && disk.blocks > 0 && disk.bavail * disk.bsize < neededBytes) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "storageFull" }, { message: "There is not enough room in this folder. Nothing was written." });
}

/** Flushes a folder's names, where the file system can: some have nothing like it. */
export const syncFolder = (path: string): Promise<void> => sync(path).catch((error: unknown) => {
  if (!["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EISDIR", "EPERM", "EBADF", "ENOSYS", "ENOTTY"].includes(codeOf(error))) throw fileError(error);
});

/** A Studio's name as a part of a file's, on any system. */
export function plainName(name: string): string {
  const plain = [...name.normalize("NFC").replace(/[^\p{L}\p{M}\p{N} _-]+/gu, " ").replace(/\s+/g, " ").trim()].slice(0, 40).join("").trim();
  return plain || "Studio";
}
const two = (value: number) => String(value).padStart(2, "0");
/** By the person's own clock. */
export const nameWithTime = (name: string, at: Date) => `${plainName(name)} ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}-${two(at.getMinutes())}-${two(at.getSeconds())}`;

/** Tries a name, then the same with a number, until `isFree` takes one. */
export async function firstFree(name: string, isFree: (name: string) => Promise<boolean>): Promise<string> {
  for (let count = 1; count < 1000; count += 1) {
    const next = count === 1 ? name : `${name} ${count}`;
    if (await isFree(next)) return next;
  }
  throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "file.exists" }] });
}

const isEmpty = async (folder: string) => (await readdir(folder)).every((name) => name === ".DS_Store");
/** Where a Studio that is put back goes, when the person names only the folder: that one if it is empty, or else a new one in it. */
export async function placeIn(folder: string, name: string): Promise<string> {
  const place = await folderAt(folder);
  try {
    if (await isEmpty(place)) return place;
    return join(place, await firstFree(plainName(name), async (next) => await statOrNull(join(place, next)) === null));
  } catch (error) {
    throw publicError(error);
  }
}

/** The path of a new folder, or of one with nothing in it. */
export async function newFolder(path: string): Promise<string> {
  const absolute = resolve(path);
  const target = join(await folderAt(dirname(absolute)), basename(absolute));
  try {
    const there = await statOrNull(target);
    if (there && !(there.isDirectory() && await isEmpty(target))) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "file.exists" }] }, { message: "There is something in this folder already. Nothing was written." });
  } catch (error) {
    throw publicError(error);
  }
  await assertOutsideStudio(target);
  return target;
}
