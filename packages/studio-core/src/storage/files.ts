import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { StudioError, invalid } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { SIDECARS } from "#storage/connection.ts";

export { isFull } from "#storage/room.ts";

/** A name in the same directory, so that publishing it stays within one file system. */
export function temporaryPath(target: string): string {
  return join(dirname(target), `.${basename(target)}.tmp-${randomUUID()}`);
}

/** Removes what killed processes left under names of `temporaryPath`. Only while none can be at work. */
export async function removeTemporaries(target: string): Promise<void> {
  const prefix = `.${basename(target)}.tmp-`;
  for (const name of await readdir(dirname(target))) if (name.startsWith(prefix)) await rm(join(dirname(target), name), { force: true });
}

export async function removeDatabaseFiles(path: string): Promise<void> {
  for (const suffix of ["", ...SIDECARS]) await rm(`${path}${suffix}`, { force: true });
}

export const alreadyThere = (name: string) => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "file.exists" }] }, { message: `There is a ${name} here already. Nothing was changed.` });
const targetExists = () => invalid([{ pointer: "", rule: "file.exists" }], "TargetPath");

/** Refuses a target that exists, or whose old journal SQLite would apply to the new file. */
export async function assertFreeTarget(target: string): Promise<void> {
  for (const suffix of ["", ...SIDECARS]) {
    const handle = await open(`${target}${suffix}`, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw targetExists();
    });
    if (!handle) continue;
    await handle.close();
    throw targetExists();
  }
}

/** Flushes a file, or a directory's list of names, to the disk. */
export async function sync(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Creates a directory below `root`, follows no link on the way, and makes every
 * step to it durable. `flushed` remembers which names need no further flush.
 */
export async function ensureDirectory(root: string, relativePath: string, flushed: Set<string> = new Set()): Promise<string> {
  let absolute = "";
  let parent = root;
  let path = "";
  for (const component of relativePath.split("/")) {
    path = path ? `${path}/${component}` : component;
    const resolved = await resolveInsideRoot(root, path);
    absolute = resolved.absolutePath;
    if (resolved.type === "file") throw new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "A file stands where Studio keeps a directory." });
    try {
      if (resolved.type === "missing") await mkdir(absolute).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      // Even when it was there: whoever made it may have been stopped before this.
      if (resolved.type === "missing" || !flushed.has(absolute)) await sync(parent);
      flushed.add(absolute);
    } catch (error) {
      const isForbidden = ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "");
      throw isForbidden ? new StudioError("SOURCE_UNAVAILABLE", { reason: "unreachable" }, { message: (error as NodeJS.ErrnoException).code === "EROFS" ? "The disk of the Studio can only be read, not written." : "The Studio directory cannot be written to.", cause: error }) : fileError(error);
    }
    parent = absolute;
  }
  return absolute;
}

export const digestMismatch = () => new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" });

export interface WriteOptions {
  /** The umask does not count for it, as it does for `mode`. */
  exactMode?: number;
  /** False for what can be made again, and is checked before it is used. */
  isFlushed?: boolean;
}

/** Writes `content` to a new file and flushes it, or throws: the content's own error as it is. */
export async function writeVerified(
  path: string, { digest, sizeBytes }: { digest: string; sizeBytes: number }, content: AsyncIterable<Uint8Array>, mode: number, { exactMode, isFlushed = true }: WriteOptions = {},
): Promise<void> {
  const handle = await disk(open(path, "wx", mode));
  try {
    const hash = createHash("sha256");
    let length = 0;
    for await (const chunk of content) {
      length += chunk.length;
      // Before writing, so that a source without end cannot fill the disk.
      if (length > sizeBytes) throw digestMismatch();
      hash.update(chunk);
      await disk(handle.writeFile(chunk));
    }
    if (length !== sizeBytes || `sha256:${hash.digest("hex")}` !== digest) throw digestMismatch();
    if (exactMode !== undefined) await disk(handle.chmod(exactMode));
    if (isFlushed) await disk(handle.sync());
  } finally {
    await handle.close();
  }
}

/**
 * Gives a finished temporary file its real name in one step. Unlike rename, a
 * link never replaces a file. `beforeLink` runs right before that step, and its
 * error leaves the target as it was.
 */
export async function publishFile(temporary: string, target: string, beforeLink?: () => Promise<void>): Promise<void> {
  await sync(temporary);
  await beforeLink?.();
  try {
    await link(temporary, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw targetExists();
    throw fileError(error);
  }
  await rm(temporary);
  await sync(dirname(target));
}

/**
 * Puts other content in the place of a file in one step: whoever reads it, or
 * finds it after a crash, has the old or the new. `beforeRename` runs right
 * before that step, and its error leaves the file as it was.
 */
export async function replaceFile(target: string, bytes: Uint8Array, mode: number, beforeRename: () => Promise<void>): Promise<void> {
  const temporary = temporaryPath(target);
  try {
    const handle = await open(temporary, "wx", mode);
    try {
      await handle.writeFile(bytes);
      // The process's umask counts when a file is made, not here.
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforeRename();
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw fileError(error);
  }
  await sync(dirname(target)).catch((cause: unknown) => {
    throw new StudioError("UNKNOWN", {}, { message: "The file was replaced, but it is not certain that the new one is on the disk.", cause });
  });
}

/** The system's code of an error, or an empty text. */
export const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";

/** What has this name, without following a link; null for nothing. */
export async function statOrNull(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    throw error;
  }
}

/** Passes the disk's failures on in public form. */
export const disk = <T>(work: Promise<T>): Promise<T> => work.catch((error: unknown) => { throw fileError(error); });

export function fileError(error: unknown): StudioError {
  if (error instanceof StudioError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const reason = code === "ENOENT" ? "missingContent" : code === "ENOSPC" || code === "EDQUOT" ? "storageFull" : "unreachable";
  const message = reason === "storageFull" ? "The disk is full. Make room, then do the same again." : code === "EROFS" ? "This disk can only be read, not written." : undefined;
  return new StudioError("SOURCE_UNAVAILABLE", { reason }, { message, cause: error });
}
