// Resolving a safe relative path below a real directory. Comparing strings is
// not enough: a symlink, or a name the file system treats as another one, can
// lead elsewhere. Studio packages contain no symlinks, so any symlink below the
// root is refused, even one that points back inside.

import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { StudioError, invalid } from "#protocol/errors.ts";
import { assertRelativePath } from "#protocol/path.ts";

/** Platforms this check has a POSIX basis for. Any other fails closed until it is tested there. */
const SUPPORTED_PLATFORMS: ReadonlySet<string> = new Set(["darwin", "linux"]);

export interface ResolvedPath {
  absolutePath: string;
  type: "file" | "directory" | "missing";
}

const HIDDEN_PATH = { kind: "path", reason: "hostPrivate" } as const;
const escape = () => new StudioError("PERMISSION_DENIED", { reason: "pathEscape" }, { redactedRefs: [HIDDEN_PATH] });
/** Another ordinary file took the name between two steps, as an editor saves. Neither was read; reading again finds the new one. */
const replaced = () => new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "The file was replaced while it was being opened.", retryable: true });
const notFound = (cause?: unknown) => new StudioError("NOT_FOUND_OR_DENIED", {}, { cause });

export function assertSupportedPlatform(platform: string = process.platform): void {
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "filesystem.safePaths" });
  }
}

async function statOrNull(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw notFound(error);
  }
}

/** What a path is called below `root`, to be shown: null for the root and for what is not below it. Names only, nothing is looked up, so it grants nothing. */
export function pathBelow(root: string, path: string): string | null {
  const below = relative(root, resolve(root, path));
  return below === "" || below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below) ? null : below;
}

/**
 * Walks `relativePath` below `root` without following any symlink. A missing
 * target is reported as such, so a caller can create it; its existing parents
 * have been checked. The answer describes this moment only: use
 * `readFileInsideRoot` to read, since another process may swap a directory.
 */
export async function resolveInsideRoot(root: string, relativePath: string): Promise<ResolvedPath> {
  assertSupportedPlatform();
  assertRelativePath(relativePath);
  let realRoot: string;
  try {
    // The caller chose the root, so a link in the root's own path is trusted.
    realRoot = await realpath(root);
  } catch (error) {
    throw notFound(error);
  }
  if (!(await statOrNull(realRoot))?.isDirectory()) throw notFound();

  const components = relativePath.split("/");
  let current = realRoot;
  let type: ResolvedPath["type"] = "directory";
  for (const [index, component] of components.entries()) {
    const next = join(current, component);
    const stat = await statOrNull(next);
    if (!stat) return { absolutePath: join(current, ...components.slice(index)), type: "missing" };
    if (stat.isSymbolicLink()) throw escape();
    type = stat.isDirectory() ? "directory" : "file";
    // Sockets, pipes and devices are not content.
    if (type === "file" && !stat.isFile()) throw escape();
    if (type === "file" && index < components.length - 1) {
      throw invalid([{ pointer: "", rule: "path.fileDirectoryConflict" }], "RelativePath");
    }
    // The disk's own spelling differs when the name matched by case or Unicode form only.
    const actual = await realpath(next).catch((error: unknown) => { throw notFound(error); });
    if (actual !== next) {
      if (actual.normalize("NFC").toLowerCase() === next.normalize("NFC").toLowerCase()) {
        throw invalid([{ pointer: "", rule: "path.collision" }], "RelativePath");
      }
      throw escape();
    }
    current = next;
  }
  return { absolutePath: current, type };
}

export interface ReadFileOptions {
  /**
   * Refuse a file that has more than one name. Its other name may lie outside
   * the root, and no path check can tell. Off by default, because pnpm and local
   * Git clones hard-link ordinary files; required when reading untrusted package input.
   */
  refuseHardLinks?: boolean;
}

/**
 * Opens a regular file below `root` for reading, checks that what was opened is
 * what was resolved, and closes it once `read` is done. The handle cannot write.
 */
export async function withFileInsideRoot<T>(
  root: string, relativePath: string, options: ReadFileOptions, read: (handle: FileHandle, opened: BigIntStats) => Promise<T>,
): Promise<T> {
  const target = await resolveInsideRoot(root, relativePath);
  if (target.type !== "file") throw notFound();
  let handle;
  try {
    // NONBLOCK: a pipe put there meanwhile must not hang the open.
    handle = await open(target.absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw notFound(error);
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw escape();
    if (options.refuseHardLinks && Number(opened.nlink) > 1) {
      throw new StudioError("PERMISSION_DENIED", { reason: "hardLink" }, { redactedRefs: [HIDDEN_PATH] });
    }
    // A parent directory may have become a symlink between the two steps.
    const again = await resolveInsideRoot(root, relativePath);
    const now = again.type === "file" ? await statOrNull(again.absolutePath) : null;
    if (!now) throw notFound();
    if (!now.isFile()) throw escape();
    if (now.dev !== opened.dev || now.ino !== opened.ino) throw replaced();
    return await read(handle, opened);
  } finally {
    await handle.close();
  }
}

/** Fills `buffer` from the start of the file and says how many bytes there were. */
export async function readFromStart(handle: FileHandle, buffer: Uint8Array): Promise<number> {
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return length;
}

/** Reads a whole regular file below `root`. One that grows meanwhile is refused. */
export async function readFileInsideRoot(
  root: string, relativePath: string, maxBytes: number, options: ReadFileOptions = {},
): Promise<Uint8Array> {
  return withFileInsideRoot(root, relativePath, options, async (handle, opened) => {
    const buffer = Buffer.alloc(Math.min(Number(opened.size), maxBytes) + 1);
    const length = await readFromStart(handle, buffer);
    if (length > maxBytes) throw invalid([{ pointer: "", rule: "input.tooLarge" }]);
    // It grew while being read: neither the old nor the new content.
    if (BigInt(length) !== opened.size) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" });
    return new Uint8Array(buffer.buffer, buffer.byteOffset, length);
  });
}
