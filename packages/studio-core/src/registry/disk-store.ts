// The content store on disk (M1-ADR-0023):
//
//   .studio/store/<blobs|trees|manifests>/sha256/<first two digits>/<64 digits>
//   .studio/store/incoming/     files being written, and what a crash left of them
//   .studio/store/quarantine/   what stood in an object's place and was not that object
//
// An object gets its name only when its bytes are verified and flushed, and has
// that name from one step to the next. Its bytes are checked again on every
// read. Reading checks no permission: whoever holds a store can read all of it.

import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, readdir, readlink, rename, rm, rmdir, symlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { StudioError, invalid } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { DIGEST_PATTERN } from "#protocol/schema/common.ts";
import type { ContentLookup, ContentRef, ContentStore } from "#registry/content-store.ts";
import { chunksOf } from "#registry/draft-files.ts";
import { ensureDirectory, fileError, sync } from "#storage/files.ts";

const STORE_PATH = ".studio/store";
const INCOMING_PATH = `${STORE_PATH}/incoming`;
const QUARANTINE_PATH = `${STORE_PATH}/quarantine`;
const SPACES = { blob: "blobs", tree: "trees", manifest: "manifests" } as const;

/** Read-only for everyone, never executable: whether a file is executable is the tree's to say. */
const OBJECT_MODE = 0o444;
/** Each one lost means that another process changed the same object meanwhile. */
const MAX_ATTEMPTS = 100;

interface ObjectPlace {
  digest: string;
  sizeBytes: number;
  directory: string;
  name: string;
  /** Starts the name of every file in incoming/ and quarantine/ that belongs to this object. */
  prefix: string;
}

const digestPattern = new RegExp(DIGEST_PATTERN);
const mismatch = () => new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" });
const missing = () => new StudioError("SOURCE_UNAVAILABLE", { reason: "missingBlob" });
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";
const isSameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;

/** Everything a path is made of is checked here, whatever the types promise. */
function placeOf(ref: ContentRef): ObjectPlace {
  const { kind, digest, sizeBytes } = Object(ref) as ContentRef;
  const issues = [
    ...(typeof kind === "string" && Object.hasOwn(SPACES, kind) ? [] : [{ pointer: "/kind", rule: "ref.kind" }]),
    ...(typeof digest === "string" && digestPattern.test(digest) ? [] : [{ pointer: "/digest", rule: "ref.digest" }]),
    ...(Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 ? [] : [{ pointer: "/sizeBytes", rule: "ref.sizeBytes" }]),
  ];
  if (issues.length > 0) throw invalid(issues, "ContentRef");
  const name = digest.slice("sha256:".length);
  return { digest, sizeBytes, directory: `${STORE_PATH}/${SPACES[kind]}/sha256/${name.slice(0, 2)}`, name, prefix: `${kind}-${name}.` };
}

const isLookup = (ref: ContentRef | ContentLookup): ref is ContentLookup => Object.hasOwn(Object(ref), "maxBytes");

/** Passes the disk's failures on in public form. */
const disk = <T>(work: Promise<T>): Promise<T> => work.catch((error: unknown) => { throw fileError(error); });

async function statOrNull(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    throw error;
  }
}

/** What stands under an object's name, or null. Without a handle it is no readable regular file, so it is not the object. */
async function openObject(path: string): Promise<{ stat: BigIntStats; handle: FileHandle | null } | null> {
  const stat = await statOrNull(path);
  if (!stat?.isFile()) return stat && { stat, handle: null };
  let handle;
  try {
    // NONBLOCK: a pipe put there meanwhile must not hang the open.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    // Its own mode forbids it, which the store never sets; or a link took its place.
    if (["EACCES", "ELOOP"].includes(codeOf(error))) return { stat, handle: null };
    throw error;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.isFile()) return { stat: opened, handle };
    await handle.close();
    return { stat: opened, handle: null };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** An open file's bytes, and an error instead of the last chunk unless all of them are the object's. */
async function* verified(handle: FileHandle, { digest, sizeBytes }: ObjectPlace): AsyncGenerator<Uint8Array> {
  const hash = createHash("sha256");
  let length = 0;
  let held: Uint8Array | null = null;
  for await (const chunk of chunksOf(handle, sizeBytes)) {
    length += chunk.length;
    if (length > sizeBytes) throw mismatch();
    hash.update(chunk);
    if (held) yield held;
    held = chunk;
  }
  if (length !== sizeBytes || `sha256:${hash.digest("hex")}` !== digest) throw mismatch();
  if (held) yield held;
}

async function holds(handle: FileHandle, object: ObjectPlace): Promise<boolean> {
  try {
    for await (const chunk of verified(handle, object)) void chunk;
    return true;
  } catch (error) {
    if (error instanceof StudioError) return false;
    throw error;
  }
}

/** Writes `content` to a new file and flushes it, or throws: the content's own error as it is. */
async function writeVerified(path: string, { digest, sizeBytes }: ObjectPlace, content: AsyncIterable<Uint8Array>): Promise<void> {
  const handle = await disk(open(path, "wx", 0o400));
  try {
    const hash = createHash("sha256");
    let length = 0;
    for await (const chunk of content) {
      length += chunk.length;
      // Before writing, so that a source without end cannot fill the disk.
      if (length > sizeBytes) throw mismatch();
      hash.update(chunk);
      await disk(handle.writeFile(chunk));
    }
    if (length !== sizeBytes || `sha256:${hash.digest("hex")}` !== digest) throw mismatch();
    await disk(handle.chmod(OBJECT_MODE));
    await disk(handle.sync());
  } finally {
    await handle.close();
  }
}

/**
 * The content store below `studioRoot`, which must exist. This only names it:
 * nothing is created before the first `put`.
 */
export function openDiskStore(studioRoot: string): ContentStore {
  /** Directories whose own names this store has flushed. */
  const flushed = new Set<string>();
  const ensure = (path: string) => ensureDirectory(studioRoot, path, flushed);

  /** A directory's absolute path, or null when it does not exist. No link on the way to it is followed. */
  async function find(path: string): Promise<string | null> {
    const { type, absolutePath } = await resolveInsideRoot(studioRoot, path);
    if (type === "file") throw new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "A file stands where the content store keeps a directory." });
    return type === "missing" ? null : absolutePath;
  }

  /** The object's files in incoming/ or quarantine/ that are the same file as `stat`. */
  async function namesIn(path: string, { prefix }: ObjectPlace, stat: BigIntStats): Promise<string[]> {
    const directory = await find(path);
    const found: string[] = [];
    for (const name of directory ? await readdir(directory) : []) {
      if (!name.startsWith(prefix)) continue;
      const other = await statOrNull(join(directory!, name));
      if (other && isSameFile(other, stat)) found.push(join(directory!, name));
    }
    return found;
  }

  /** Whether the file has a name outside the store, through which it could be written to. */
  async function isLinkedElsewhere(path: string, object: ObjectPlace, stat: BigIntStats): Promise<boolean> {
    if (Number(stat.nlink) <= 1) return false;
    const own = [...await namesIn(INCOMING_PATH, object, stat), ...await namesIn(QUARANTINE_PATH, object, stat)];
    // Counted again afterwards: a `put` that just finished takes its second name away.
    const now = await statOrNull(path);
    return !now || Number(now.nlink) - 1 > own.length;
  }

  /** Whether the object is in place and sound, which includes making it durable; otherwise what is there instead, or null. */
  async function examine(target: string, object: ObjectPlace): Promise<"sound" | BigIntStats | null> {
    const found = await openObject(target);
    if (!found?.handle) return found && found.stat;
    const { stat, handle } = found;
    try {
      if (!await holds(handle, object)) return stat;
      // Files in incoming/ that already are the object: their `put` has only their removal left to do, if it still runs.
      if (Number(stat.nlink) > 1) for (const name of await namesIn(INCOMING_PATH, object, stat)) await rm(name, { force: true });
      if (await isLinkedElsewhere(target, object, stat)) return stat;
      if ((Number(stat.mode) & 0o7777) !== OBJECT_MODE) await handle.chmod(OBJECT_MODE);
      // Whoever stored it may have been stopped before this.
      await handle.sync();
      return "sound";
    } finally {
      await handle.close();
    }
  }

  /**
   * Puts a verified file in the place of `found`, which stays in quarantine.
   * False when something else is there by now, or nothing.
   *
   * The new file replaces the old one in one step. Moving the old one away first
   * could take away what another process has just repaired, and a crash would
   * then leave nothing. This way the worst is that one sound copy replaces another.
   */
  async function replace(temporary: string, target: string, found: BigIntStats, { prefix }: ObjectPlace): Promise<boolean> {
    const quarantine = await ensure(QUARANTINE_PATH);
    const aside = join(quarantine, `${prefix}${randomUUID()}`);
    if (found.isDirectory()) {
      // A file cannot replace a directory. Onto an empty directory only a directory can be moved, never a repaired object.
      await mkdir(aside);
      try {
        await rename(target, aside);
      } catch (error) {
        await rmdir(aside);
        if (["ENOENT", "EISDIR", "ENOTDIR"].includes(codeOf(error))) return false;
        throw error;
      }
      await sync(quarantine);
      return false;
    }
    try {
      // A second name for a symlink would, on macOS, be one for the file it leads to.
      if (found.isSymbolicLink()) await symlink(await readlink(target), aside);
      else await link(target, aside);
    } catch (error) {
      if (["ENOENT", "EINVAL"].includes(codeOf(error))) return false;
      throw error;
    }
    await sync(quarantine);
    // Last, because the flush takes time in which another process may have repaired it.
    const [kept, now] = [await statOrNull(aside), await statOrNull(target)];
    if (!kept || !now || !isSameFile(now, found) || !(found.isSymbolicLink() || isSameFile(kept, found))) {
      await rm(aside, { force: true });
      return false;
    }
    await rename(temporary, target);
    return true;
  }

  /** Gives a verified file the object's name, unless the object is there already. */
  async function place(temporary: string, object: ObjectPlace): Promise<void> {
    const directory = await ensure(object.directory);
    const target = join(directory, object.name);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      // Unlike rename, a link never replaces a file.
      const isPlaced = await link(temporary, target).then(() => true, (error: unknown) => {
        if (codeOf(error) === "EEXIST") return false;
        throw error;
      });
      const found = isPlaced ? "sound" : await examine(target, object);
      if (found === "sound" || (found && await replace(temporary, target, found, object))) return sync(directory);
    }
    throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { retryable: true });
  }

  async function has(object: ObjectPlace): Promise<boolean> {
    const directory = await find(object.directory);
    if (!directory) return false;
    const target = join(directory, object.name);
    const stat = await statOrNull(target);
    if (!stat?.isFile() || Number(stat.size) !== object.sizeBytes || (Number(stat.mode) & 0o7777) !== OBJECT_MODE) return false;
    if (await isLinkedElsewhere(target, object, stat)) return false;
    // Callers skip `put` for it, so its name must be as durable as `put` makes it.
    await ensure(object.directory);
    await sync(directory);
    return true;
  }

  async function openForReading(object: ObjectPlace): Promise<{ handle: FileHandle; stat: BigIntStats }> {
    const directory = await find(object.directory);
    const found = directory ? await openObject(join(directory, object.name)) : null;
    if (!found) throw missing();
    if (!found.handle) throw mismatch();
    return { handle: found.handle, stat: found.stat };
  }

  return {
    async has(ref) {
      return disk(has(placeOf(ref)));
    },
    async put(ref, content) {
      const object = placeOf(ref);
      const temporary = join(await disk(ensure(INCOMING_PATH)), `${object.prefix}${randomUUID()}`);
      try {
        await writeVerified(temporary, object, content);
        await disk(place(temporary, object));
      } finally {
        // Its own file only. Nothing proves that nobody is writing the others (M1-ADR-0023).
        await rm(temporary, { force: true }).catch(() => {});
      }
    },
    async *read(ref) {
      const object = placeOf(isLookup(ref) ? { ...ref, sizeBytes: ref.maxBytes } as ContentRef : ref);
      const { handle, stat } = await disk(openForReading(object));
      try {
        // Nobody said how long it is, so its digest alone decides.
        if (isLookup(ref) && Number(stat.size) > ref.maxBytes) throw new StudioError("BUDGET_EXCEEDED", { dimension: "content.bytes" });
        yield* verified(handle, isLookup(ref) ? { ...object, sizeBytes: Number(stat.size) } : object);
      } catch (error) {
        throw fileError(error);
      } finally {
        await handle.close();
      }
    },
  };
}
