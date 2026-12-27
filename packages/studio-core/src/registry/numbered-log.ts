// Append-only logs on disk: one numbered file per entry, from 1 without gaps.
//
//   <directory>/00000001.json
//
// A file is written under a temporary name and then linked to the next free
// number, which only one process can do. Whoever loses reads what won and
// decides again, so each entry was checked against every one before it. There
// is no lock to be left behind (M1-ADR-0021). Releases, their lifecycle, the
// approved sources, the projects and their grants are all kept this way.

import { open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Type, type TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { canonicalBytes } from "#protocol/canonical.ts";
import { decodeJson, type DecodeLimits } from "#protocol/decode.ts";
import { schemaIssues } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot, type ResolvedPath } from "#protocol/fs-path.ts";
import { DIGEST_PATTERN, SchemaVersionSchema } from "#protocol/schema/common.ts";
import { digestOf } from "#protocol/sha256.ts";
import { SCHEMA_VERSION, assessSchemaVersion } from "#protocol/version.ts";
import { ensureDirectory, fileError, publishFile, sync, temporaryPath } from "#storage/files.ts";

/** What every entry has besides its own fields. `entryDigest` covers all the others: it finds damage that still looks like an entry. */
export const LOG_FIELDS = {
  schemaVersion: SchemaVersionSchema,
  sequence: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
  entryDigest: Type.String({ pattern: DIGEST_PATTERN }),
};
export interface LogEntry { schemaVersion: 1; sequence: number; entryDigest: string }

/** One log. `owns` tells an entry that was moved here from another log. */
export interface LogPlace<T> {
  path: string;
  owns?: (entry: T) => boolean;
  /** Files of another purpose in the same directory. */
  others?: RegExp;
}
export interface LogListing {
  /** The highest number, which is how many entries there are. */
  last: number;
  /** Files of writers that did not finish. Never entries. */
  leftovers: { name: string; sequence: number }[];
  others: string[];
}

const MAX_ENTRY_BYTES = 64 * 1024;
const ENTRY_NAME = /^(\d{8})\.json$/;
const TEMPORARY_NAME = /^\.(\d{8})\.json\.tmp-[0-9a-f-]{36}$/;

export const entryName = (sequence: number) => `${String(sequence).padStart(8, "0")}.json`;

type Damaged = (cause?: unknown) => StudioError;

export interface SealedDocument {
  /** Names it in errors about its version. */
  documentType: string;
  validator: { Check(value: unknown): boolean; Errors(value: unknown): Parameters<typeof schemaIssues>[0] };
  /** The field with the digest of all others: it finds damage that still looks like the document. */
  digestField: string;
  damaged: Damaged;
  limits?: DecodeLimits;
}

/** A document of Studio's own that has a digest over itself. Damage is an error, never another content. */
export function parseSealed<T>(bytes: Uint8Array, { documentType, validator, digestField, damaged, limits }: SealedDocument): T {
  let value: unknown;
  try {
    value = decodeJson(bytes, limits);
  } catch (error) {
    throw damaged(error);
  }
  const found = typeof value === "object" && value !== null ? (value as { schemaVersion?: unknown }).schemaVersion : undefined;
  if (assessSchemaVersion(found) === "newer") throw new StudioError("UNSUPPORTED_VERSION", { documentType, found: found as number, supported: SCHEMA_VERSION, direction: "newer" });
  if (!validator.Check(value)) throw damaged(invalid(schemaIssues(validator.Errors(value)), documentType));
  const { [digestField]: digest, ...content } = value as Record<string, unknown>;
  if (digestOf(canonicalBytes(content)) !== digest) throw damaged();
  return value as T;
}

/** Whether these bytes are an entry as it was written under this number, of whichever log. */
export function isSealedEntry(bytes: Uint8Array, sequence: number): boolean {
  try {
    const { entryDigest, ...content } = decodeJson(bytes) as Record<string, unknown>;
    return content.sequence === sequence && digestOf(canonicalBytes(content)) === entryDigest;
  } catch {
    return false;
  }
}

/** The names in one of Studio's own directories; none when it does not exist. Anything else that keeps us from reading it is an error. */
export async function namesIn(studioRoot: string, path: string, damaged: Damaged): Promise<string[]> {
  let resolved: ResolvedPath;
  try {
    resolved = await resolveInsideRoot(studioRoot, path);
  } catch (error) {
    const { code, cause } = error as StudioError;
    // A file where a directory belongs, or a name spelled in another case.
    if (code === "INVALID_SCHEMA") throw damaged(error);
    // The disk refused, which says nothing about what is there.
    if (code === "NOT_FOUND_OR_DENIED" && cause && (cause as NodeJS.ErrnoException).code !== "ENOENT") throw fileError(cause);
    throw error;
  }
  if (resolved.type === "missing") return [];
  if (resolved.type === "file") throw damaged();
  try {
    // Finder writes this one.
    return (await readdir(resolved.absolutePath)).filter((name) => name !== ".DS_Store");
  } catch (error) {
    throw fileError(error);
  }
}

async function assertDurable(directory: string): Promise<void> {
  try {
    await sync(directory);
  } catch (error) {
    // Visible, but perhaps not after a power failure. Doing it again settles it.
    throw notDurable(error);
  }
}
export const notDurable = (cause: unknown) => new StudioError("UNKNOWN", {}, { message: "The record was written, but it is not certain that it is on the disk. Do the same again.", retryable: true, cause });

/** `subject` names an entry in messages, `documentType` in errors about its version. */
export function numberedLog<T extends LogEntry>({ subject, documentType, schema }: { subject: string; documentType: string; schema: TSchema }) {
  type Content = Omit<T, keyof LogEntry>;
  const validator = Compile(schema);
  const damaged: Damaged = (cause) => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: `A ${subject} is damaged.`, cause });

  /** An entry by its bytes alone, as they stand in a backup. */
  const parse = (bytes: Uint8Array) => parseSealed<T>(bytes, { documentType, validator, digestField: "entryDigest", damaged });

  /** An entry's file by its path, whatever its place says about it. */
  async function readFile(studioRoot: string, path: string): Promise<T> {
    const bytes = await readFileInsideRoot(studioRoot, path, MAX_ENTRY_BYTES).catch((error: unknown) => {
      const { code, cause } = error as StudioError;
      if (code === "NOT_FOUND_OR_DENIED" && cause) throw fileError(cause);
      // Entries are never removed, and never this large.
      throw code === "NOT_FOUND_OR_DENIED" || code === "INVALID_SCHEMA" ? damaged(error) : fileError(error);
    });
    return parse(bytes);
  }

  async function list(studioRoot: string, { path, others: isOther }: LogPlace<T>): Promise<LogListing> {
    const listing: LogListing = { last: 0, leftovers: [], others: [] };
    for (const name of await namesIn(studioRoot, path, damaged)) {
      const temporary = TEMPORARY_NAME.exec(name);
      const entry = ENTRY_NAME.exec(name);
      if (temporary) listing.leftovers.push({ name, sequence: Number(temporary[1]) });
      else if (entry) listing.last = Math.max(listing.last, Number(entry[1]));
      else if (isOther?.test(name)) listing.others.push(name);
      // A name nobody here writes may be an entry that was renamed.
      else throw damaged();
    }
    return listing;
  }

  async function readOne(studioRoot: string, { path, owns }: LogPlace<T>, sequence: number): Promise<T> {
    const entry = await readFile(studioRoot, `${path}/${entryName(sequence)}`);
    // A sound entry in the wrong place says nothing about this log.
    if (entry.sequence !== sequence || (owns && !owns(entry))) throw damaged();
    return entry;
  }

  /** The first `last` entries. Damage is an error, never a shorter list. */
  async function read(studioRoot: string, place: LogPlace<T>, last: number): Promise<T[]> {
    const entries: T[] = [];
    // By number, not by what the listing showed: a listing made while others write may skip one.
    for (let sequence = 1; sequence <= last; sequence += 1) entries.push(await readOne(studioRoot, place, sequence));
    return entries;
  }

  /** All entries there are now. */
  async function readAll(studioRoot: string, place: LogPlace<T>): Promise<T[]> {
    return read(studioRoot, place, (await list(studioRoot, place)).last);
  }

  /**
   * Adds the entry with this number. False when another process took the number
   * first; nothing has changed then. True means the entry is on the disk.
   * `beforeLink` runs when only the last step is left, and its error stops it.
   */
  async function append(studioRoot: string, place: LogPlace<T>, sequence: number, content: Content, beforeLink?: () => Promise<void>): Promise<boolean> {
    const body = { schemaVersion: SCHEMA_VERSION as 1, sequence, ...content };
    const entry = { ...body, entryDigest: digestOf(canonicalBytes(body)) };
    const text = Buffer.from(`${JSON.stringify(entry, null, 2)}\n`);
    // One entry that cannot be read would close the whole log.
    if (text.length > MAX_ENTRY_BYTES) throw invalid([{ pointer: "", rule: "input.tooLarge" }], documentType);
    parse(text);

    const directory = await ensureDirectory(studioRoot, place.path);
    const target = join(directory, entryName(sequence));
    const temporary = temporaryPath(target);
    let failure: unknown = null;
    try {
      const handle = await open(temporary, "wx", 0o644);
      try {
        await handle.writeFile(text);
      } finally {
        await handle.close();
      }
      await publishFile(temporary, target, beforeLink);
    } catch (error) {
      failure = error;
    }
    if (failure === null) return true;

    await rm(temporary, { force: true }).catch(() => {});
    // The entry may be in place although a later step failed, or another's may be. The disk knows.
    if ((await list(studioRoot, place)).last < sequence) throw fileError(failure);
    if ((await readOne(studioRoot, place, sequence)).entryDigest !== entry.entryDigest) return false;
    await assertDurable(directory);
    return true;
  }

  /** For entries somebody else wrote: they may have been stopped before those were durable. */
  async function confirm(studioRoot: string, { path }: LogPlace<T>): Promise<void> {
    await assertDurable(await ensureDirectory(studioRoot, path));
  }

  /**
   * Removes temporary files that can no longer become an entry because their
   * number is taken. One for a number still free may belong to a running process.
   */
  async function clearLeftovers(studioRoot: string, place: LogPlace<T>): Promise<void> {
    try {
      const { last, leftovers } = await list(studioRoot, place);
      if (leftovers.length === 0) return;
      // Beside damage they may be all that is left of an entry.
      await read(studioRoot, place, last);
      const { absolutePath } = await resolveInsideRoot(studioRoot, place.path);
      for (const { name, sequence } of leftovers) if (sequence <= last) await rm(join(absolutePath, name), { force: true });
    } catch {
      // They are ignored where they lie, and the next writer tries again.
    }
  }

  /**
   * Adds the entry that `decide` makes of all earlier ones, deciding again
   * whenever another process was faster. Null adds nothing. Gives the entries
   * that there are then, all of them on the disk.
   */
  async function change(studioRoot: string, place: LogPlace<T>, decide: (entries: T[]) => Content | null): Promise<{ isChanged: boolean; entries: T[] }> {
    for (;;) {
      const { last } = await list(studioRoot, place);
      const entries = await read(studioRoot, place, last);
      const content = decide(entries);
      if (content && !await append(studioRoot, place, last + 1, content)) continue;
      if (!content) await confirm(studioRoot, place);
      await clearLeftovers(studioRoot, place);
      return { isChanged: content !== null, entries: content ? [...entries, await readOne(studioRoot, place, last + 1)] : entries };
    }
  }

  return { damaged, parse, list, read, readAll, readOne, readFile, append, confirm, clearLeftovers, change };
}
