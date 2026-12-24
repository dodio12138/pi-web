// Release records on disk: one numbered file per release, per resource.
//
//   .studio/catalog/releases/<libraryId>/<resourceId>/00000001.json
//
// A file is written under a temporary name and then linked to the next free
// number, which only one process can do. Whoever loses reads what won and
// decides again, so each release was checked against every one before it. There
// is no lock to be left behind (M1-ADR-0021).

import { mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { canonicalBytes } from "#protocol/canonical.ts";
import { decodeJson } from "#protocol/decode.ts";
import { schemaIssues } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import { isId, type ResourceKey } from "#protocol/ids.ts";
import { ReleaseRecordSchema, ResourceKindSchema, SlugSchema, type ReleaseRecord } from "#protocol/manifest.ts";
import { DIGEST_PATTERN, SchemaVersionSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { digestOf } from "#protocol/sha256.ts";
import { SCHEMA_VERSION, assessSchemaVersion } from "#protocol/version.ts";
import { fileError, publishFile, sync, temporaryPath } from "#storage/files.ts";

export const CATALOG_PATH = ".studio/catalog";
const RELEASES_PATH = `${CATALOG_PATH}/releases`;

const ReleaseEntrySchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  sequence: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
  /** Copied from the manifest, so that the catalog can be checked without the content store. */
  kind: ResourceKindSchema,
  slug: SlugSchema,
  record: ReleaseRecordSchema,
  /** Of everything above. It finds damage that still looks like a record. */
  entryDigest: Type.String({ pattern: DIGEST_PATTERN }),
});
export type ReleaseEntry = Static<typeof ReleaseEntrySchema>;
const entryValidator = Compile(ReleaseEntrySchema);

const MAX_ENTRY_BYTES = 64 * 1024;
const ENTRY_NAME = /^(\d{8})\.json$/;
const TEMPORARY_NAME = /^\.(\d{8})\.json\.tmp-[0-9a-f-]{36}$/;

export interface ReleaseLog {
  /** In the order they were published. */
  entries: ReleaseEntry[];
  /** Files of publishes that did not finish. Never releases. */
  leftovers: { name: string; sequence: number }[];
}

const entryName = (sequence: number) => `${String(sequence).padStart(8, "0")}.json`;
const resourcePath = (key: ResourceKey) => `${RELEASES_PATH}/${key.libraryId}/${key.resourceId}`;
const damaged = (cause?: unknown) => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "A release record in the catalog is damaged.", cause });

function digestEntry(entry: Omit<ReleaseEntry, "entryDigest">): string {
  return digestOf(canonicalBytes(entry));
}

function parseEntry(bytes: Uint8Array, key: ResourceKey, sequence: number): ReleaseEntry {
  let value: unknown;
  try {
    value = decodeJson(bytes);
  } catch (error) {
    throw damaged(error);
  }
  const found = typeof value === "object" && value !== null ? (value as { schemaVersion?: unknown }).schemaVersion : undefined;
  if (assessSchemaVersion(found) === "newer") throw new StudioError("UNSUPPORTED_VERSION", { documentType: "ReleaseEntry", found: found as number, supported: SCHEMA_VERSION, direction: "newer" });
  if (!entryValidator.Check(value)) throw damaged(invalid(schemaIssues(entryValidator.Errors(value)), "ReleaseEntry"));
  const { entryDigest, ...content } = value as unknown as ReleaseEntry;
  if (digestEntry(content) !== entryDigest) throw damaged();
  // A sound record in the wrong place says nothing about this resource.
  if (content.sequence !== sequence || content.record.libraryId !== key.libraryId || content.record.resourceId !== key.resourceId) throw damaged();
  return value as unknown as ReleaseEntry;
}

/** The names in a directory of the catalog; none when it does not exist. Anything else that keeps us from reading it is an error. */
async function namesIn(studioRoot: string, path: string): Promise<string[]> {
  const { type, absolutePath } = await resolveInsideRoot(studioRoot, path);
  if (type === "missing") return [];
  if (type === "file") throw damaged();
  try {
    return await readdir(absolutePath);
  } catch (error) {
    throw fileError(error);
  }
}

/** Which numbers a resource's directory shows, and what unfinished publishes left there. */
async function listReleases(studioRoot: string, key: ResourceKey): Promise<{ last: number; leftovers: ReleaseLog["leftovers"] }> {
  const leftovers: ReleaseLog["leftovers"] = [];
  let last = 0;
  for (const name of await namesIn(studioRoot, resourcePath(key))) {
    const temporary = TEMPORARY_NAME.exec(name);
    const entry = ENTRY_NAME.exec(name);
    if (temporary) leftovers.push({ name, sequence: Number(temporary[1]) });
    else if (entry) last = Math.max(last, Number(entry[1]));
    // Finder writes this one. A name nobody here writes may be a record that was renamed.
    else if (name !== ".DS_Store") throw damaged();
  }
  return { last, leftovers };
}

async function readEntry(studioRoot: string, key: ResourceKey, sequence: number): Promise<ReleaseEntry> {
  const path = `${resourcePath(key)}/${entryName(sequence)}`;
  const bytes = await readFileInsideRoot(studioRoot, path, MAX_ENTRY_BYTES).catch((error: unknown) => {
    const { code, cause } = error as StudioError;
    if (code === "NOT_FOUND_OR_DENIED" && cause) throw fileError(cause);
    // Records are never removed, and never this large.
    throw code === "NOT_FOUND_OR_DENIED" || code === "INVALID_SCHEMA" ? damaged(error) : fileError(error);
  });
  return parseEntry(bytes, key, sequence);
}

/** All releases of a resource. Damage is an error, never a shorter list. */
export async function readReleaseLog(studioRoot: string, key: ResourceKey): Promise<ReleaseLog> {
  const { last, leftovers } = await listReleases(studioRoot, key);
  const entries: ReleaseEntry[] = [];
  const versions = new Set<string>();
  // By number, not by what the listing showed: a listing made while others publish may skip one.
  for (let sequence = 1; sequence <= last; sequence += 1) {
    const entry = await readEntry(studioRoot, key, sequence);
    if (versions.has(entry.record.version) || entry.kind !== (entries[0] ?? entry).kind) throw damaged();
    versions.add(entry.record.version);
    entries.push(entry);
  }
  return { entries, leftovers };
}

/** Other resources of the library whose latest release has this slug. Null when some could not be read. */
export async function resourcesWithSlug(studioRoot: string, key: ResourceKey, slug: string): Promise<string[] | null> {
  const found: string[] = [];
  try {
    for (const resourceId of await namesIn(studioRoot, `${RELEASES_PATH}/${key.libraryId}`)) {
      if (!isId("resource", resourceId) || resourceId === key.resourceId) continue;
      const other = { libraryId: key.libraryId, resourceId };
      const { last } = await listReleases(studioRoot, other);
      if (last > 0 && (await readEntry(studioRoot, other, last)).slug === slug) found.push(resourceId);
    }
  } catch (error) {
    if (error instanceof StudioError) return null;
    throw error;
  }
  return found;
}

/** Creates a resource's directory and makes every step of the way to it durable. */
async function ensureDirectory(studioRoot: string, key: ResourceKey): Promise<string> {
  let absolute = "";
  let parent = studioRoot;
  let path = "";
  for (const component of resourcePath(key).split("/")) {
    path = path ? `${path}/${component}` : component;
    const resolved = await resolveInsideRoot(studioRoot, path);
    absolute = resolved.absolutePath;
    try {
      if (resolved.type === "file") throw damaged();
      if (resolved.type === "missing") await mkdir(absolute).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      // Even when it was there: whoever made it may have been stopped before this.
      await sync(parent);
    } catch (error) {
      throw fileError(error);
    }
    parent = absolute;
  }
  return absolute;
}

/**
 * Adds the release that follows `sequence - 1`. False when another process took
 * that number first; nothing has changed then. True means the record is on disk.
 */
export async function appendRelease(studioRoot: string, content: { sequence: number; kind: ReleaseEntry["kind"]; slug: string; record: ReleaseRecord }): Promise<boolean> {
  const { record, sequence } = content;
  const directory = await ensureDirectory(studioRoot, record);
  const target = join(directory, entryName(sequence));
  const temporary = temporaryPath(target);
  const body = { schemaVersion: SCHEMA_VERSION as 1, ...content };
  const entry: ReleaseEntry = { ...body, entryDigest: digestEntry(body) };
  let failure: unknown = null;
  try {
    const handle = await open(temporary, "wx", 0o644);
    try {
      await handle.writeFile(`${JSON.stringify(entry, null, 2)}\n`);
    } finally {
      await handle.close();
    }
    await publishFile(temporary, target);
  } catch (error) {
    failure = error;
  }
  if (failure === null) return true;

  await rm(temporary, { force: true }).catch(() => {});
  // The record may be in place although a later step failed, or another's may be. The disk knows.
  const { entries } = await readReleaseLog(studioRoot, record);
  const present = entries[sequence - 1];
  if (!present) throw fileError(failure);
  if (present.record.releaseId !== record.releaseId) return false;
  await assertDurable(directory);
  return true;
}

async function assertDurable(directory: string): Promise<void> {
  try {
    await sync(directory);
  } catch (error) {
    // Visible, but perhaps not after a power failure. Publishing again settles it.
    throw new StudioError("UNKNOWN", {}, { message: "The release record was written, but it is not certain that it is on the disk. Publish again.", retryable: true, cause: error });
  }
}

/** For a release somebody else recorded: they may have been stopped before it was durable. */
export async function confirmReleases(studioRoot: string, key: ResourceKey): Promise<void> {
  await assertDurable(await ensureDirectory(studioRoot, key));
}

/**
 * Removes temporary files that can no longer become a record because their
 * number is taken. One for a number still free may belong to a running process.
 */
export async function clearLeftovers(studioRoot: string, key: ResourceKey): Promise<void> {
  try {
    const { entries, leftovers } = await readReleaseLog(studioRoot, key);
    const { absolutePath } = await resolveInsideRoot(studioRoot, resourcePath(key));
    for (const { name, sequence } of leftovers) if (sequence <= entries.length) await rm(join(absolutePath, name), { force: true });
  } catch {
    // They are ignored where they lie, and the next publish tries again.
  }
}
