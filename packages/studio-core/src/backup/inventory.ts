// What of a Studio's folder goes into a backup, and in which order (M6-ADR-0077).
//
// Everything below the folder is one of three: what nobody can make again, which
// goes in; what can be made again or is a leftover, which is left out and known
// here; and what nobody here knows, which is left out and named.
//
// The order makes the backup hold together while others go on writing: whatever
// refers to something is copied before that is listed. Records are only ever
// added and never changed, so what they refer to is found then.

import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { exclusionRule } from "#protocol/file-names.ts";
import { isId, type ResourceKey } from "#protocol/ids.ts";
import { EVENTS_PATH } from "#registry/lifecycle.ts";
import { RELEASES_PATH, REVOKED_NAME } from "#registry/catalog.ts";
import type { ContentRef } from "#registry/content-store.ts";
import { entryName } from "#registry/numbered-log.ts";
import { codeOf } from "#storage/files.ts";

const LOCAL = ".studio/local";
const STORE = ".studio/store";
export const STUDIO_FILE = "studio.yaml";
/** Kept by the person, in files of any name. */
const OWN = ["AGENTS.md", "library", "policies", "profiles"];
/** Numbered logs that stand alone. Whichever names something of another comes before it. */
const LOGS_FIRST = ["sessions", "tasks", "grants"];
const LOGS_LAST = ["sources", "projects"];
export const DATABASES = ["context", "execution"] as const;
export type DatabaseName = (typeof DATABASES)[number];
export const databasePath = (name: DatabaseName) => `.studio/db/${name}.sqlite`;

/** What may stand in each of Studio's own folders, whether it goes into a backup or not. */
const KNOWN: Record<string, RegExp> = {
  "": new RegExp(`^(${[STUDIO_FILE, ...OWN].map((name) => name.replace(".", "\\.")).join("|")}|\\.studio)$`),
  ".studio": /^(catalog|store|local|db|write-lock\.sqlite(-journal)?)$/,
  ".studio/catalog": /^(releases|events)$/,
  // Files that were being written, and what stood in an object's place.
  [STORE]: /^(blobs|trees|manifests|incoming|quarantine)$/,
  // `backups` says where on this machine copies are, which is nothing for a copy.
  [LOCAL]: /^(sources|projects|grants|sessions|tasks|workflows|backups)$/,
  // The index is made again from the catalog, also one that was damaged and moved aside.
  ".studio/db": /^(registry-index\.sqlite.*|(context|execution)\.sqlite(-wal|-shm|-journal|\.rebuild-lock(-journal)?)?)$/,
};
/** Where the page puts a database before it upgrades it. They may hold what was deleted since. */
const OLD_COPIES = "backups";
const TEMPORARY = /^\..+\.tmp-[0-9a-f-]{36}(-wal|-shm|-journal)?$/;

export interface LeftOut {
  path: string;
  /** `unknown`: nothing of Studio, as far as this version knows. `oldCopies`: databases as they were before an upgrade. */
  why: "unknown" | "oldCopies" | "link" | "special";
}
export interface Problem {
  path: string;
  /** `missing`: there was one, or another record names it. `changing`: it was never the same for as long as it takes to read. */
  why: "missing" | "damaged" | "unreadable" | "changing";
  /** The release that lacks it, by the name and version that a person knows. */
  release?: string;
}
export interface Notes { problems: Problem[]; leftOut: LeftOut[] }
/** Something to copy: a file, or a folder of the person's with nothing in it. */
export interface Found { path: string; isFolder?: boolean }

async function namesIn(root: string, path: string, notes: Notes): Promise<Dirent[]> {
  try {
    const entries = await readdir(join(root, path), { withFileTypes: true });
    return entries.filter(({ name }) => exclusionRule(name) !== "exclude.systemFile" && !TEMPORARY.test(name)).sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch (error) {
    if (codeOf(error) !== "ENOENT") notes.problems.push({ path, why: codeOf(error) === "ENOTDIR" ? "damaged" : "unreadable" });
    return [];
  }
}

async function* own(root: string, path: string, entry: Pick<Dirent, "isDirectory" | "isFile" | "isSymbolicLink">, notes: Notes): AsyncGenerator<Found> {
  // One that no list could name is told, and holds up nothing else.
  if (!placeOf(path)) notes.problems.push({ path: path.toWellFormed(), why: "unreadable" });
  else if (entry.isFile()) yield { path };
  else if (!entry.isDirectory()) notes.leftOut.push({ path, why: entry.isSymbolicLink() ? "link" : "special" });
  else {
    const entries = await namesIn(root, path, notes);
    if (entries.length === 0) yield { path, isFolder: true };
    for (const inside of entries) yield* own(root, `${path}/${inside.name}`, inside, notes);
  }
}

/** Every entry up to the last, also one that is missing: a list made while others write may skip one. */
async function* numbered(root: string, path: string, notes: Notes): AsyncGenerator<Found> {
  let last = 0;
  for (const { name } of await namesIn(root, path, notes)) {
    const sequence = /^(\d{8})\.json$/.exec(name)?.[1];
    if (sequence) last = Math.max(last, Number(sequence));
    else if (!REVOKED_NAME.test(name)) notes.leftOut.push({ path: `${path}/${name}`, why: "unknown" });
  }
  for (let sequence = 1; sequence <= last; sequence += 1) yield { path: `${path}/${entryName(sequence)}` };
}

/** The folders of the resources below the catalog's releases or events. */
async function* resourcesBelow(root: string, area: string, notes: Notes): AsyncGenerator<string> {
  for (const library of await namesIn(root, area, notes)) {
    if (!isId("library", library.name)) notes.leftOut.push({ path: `${area}/${library.name}`, why: "unknown" });
    else for (const resource of await namesIn(root, `${area}/${library.name}`, notes)) {
      const path = `${area}/${library.name}/${resource.name}`;
      if (isId("resource", resource.name)) yield path;
      else notes.leftOut.push({ path, why: "unknown" });
    }
  }
}

/** What refers to nothing here, or is referred to only by what never changes; and names of things in the databases, which these must not lack. */
export async function* beforeDatabases(root: string, notes: Notes): AsyncGenerator<Found> {
  yield { path: STUDIO_FILE };
  for (const [path, known] of Object.entries(KNOWN)) for (const entry of await namesIn(root, path, notes)) {
    if (path === "" && OWN.includes(entry.name)) yield* own(root, entry.name, entry, notes);
    else if (!known.test(entry.name)) notes.leftOut.push({ path: path ? `${path}/${entry.name}` : entry.name, why: path === "" && entry.name === OLD_COPIES ? "oldCopies" : "unknown" });
  }
  for (const { name } of await namesIn(root, `${LOCAL}/workflows`, notes)) {
    const path = `${LOCAL}/workflows/${name}`;
    if (placeOf(path)) yield { path };
    else notes.leftOut.push({ path, why: "unknown" });
  }
}

export async function* afterDatabases(root: string, notes: Notes): AsyncGenerator<Found> {
  // A database that is there has a log of what was deleted, which began before it.
  for (const name of LOGS_FIRST) yield* numbered(root, `${LOCAL}/${name}`, notes);
  // The mark of a revoked release follows its event, and that its release.
  for await (const path of resourcesBelow(root, RELEASES_PATH, notes)) for (const { name } of await namesIn(root, path, notes)) if (REVOKED_NAME.test(name)) yield { path: `${path}/${name}` };
  for (const area of [EVENTS_PATH, RELEASES_PATH]) for await (const path of resourcesBelow(root, area, notes)) yield* numbered(root, path, notes);
  for (const name of LOGS_LAST) yield* numbered(root, `${LOCAL}/${name}`, notes);
  // Last: content is stored before anything names it.
  for (const space of ["manifests", "trees", "blobs"]) for (const { name: digits } of await namesIn(root, `${STORE}/${space}/sha256`, notes)) {
    const directory = `${STORE}/${space}/sha256/${digits}`;
    for (const { name } of await namesIn(root, directory, notes)) {
      const path = `${directory}/${name}`;
      if (placeOf(path)) yield { path };
      else notes.leftOut.push({ path, why: "unknown" });
    }
  }
}

const KINDS = { blobs: "blob", trees: "tree", manifests: "manifest" } as const;
/** An object by its path, as the store asks for it. Null for anything else. */
export function objectRef(path: string, sizeBytes: number): ContentRef | null {
  const place = placeOf(path);
  return place?.kind === "object" ? { kind: KINDS[path.split("/")[2] as keyof typeof KINDS], digest: place.digest, sizeBytes } as ContentRef : null;
}

/** What a path in a backup is. */
export type Place =
  | { kind: "studio" }
  | { kind: "own" }
  | { kind: "database"; name: DatabaseName }
  | { kind: "log"; name: string }
  | { kind: "started" }
  | { kind: "catalog"; key: ResourceKey; isRelease: boolean }
  | { kind: "object"; digest: string };

const CATALOG = new RegExp(`^${RELEASES_PATH.replace(/releases$/, "(releases|events)").replaceAll(".", "\\.")}/([^/]+)/([^/]+)/\\d{8}(\\.revoked)?\\.json$`);
/** The longest that any system has: 255 units of UTF-16, each up to three bytes long. Resources that are published have to be shorter; these are the person's own files. */
const MAX_OWN_NAME_BYTES = 3 * 255;
const isPlain = (component: string) => component !== "" && component !== "." && component !== ".." && !component.includes("\0") && component.isWellFormed() && Buffer.byteLength(component) <= MAX_OWN_NAME_BYTES;

/** Null for a path that no backup has: one read from outside may name anything. */
export function placeOf(path: string): Place | null {
  if (path === STUDIO_FILE) return { kind: "studio" };
  const parts = path.split("/");
  if (OWN.includes(parts[0])) return parts.every(isPlain) ? { kind: "own" } : null;
  const object = /^\.studio\/store\/(?:blobs|trees|manifests)\/sha256\/([0-9a-f]{2})\/(\1[0-9a-f]{62})$/.exec(path);
  if (object) return { kind: "object", digest: `sha256:${object[2]}` };
  const [, area, libraryId, resourceId, isMark] = CATALOG.exec(path) ?? [];
  if (area) return isId("library", libraryId) && isId("resource", resourceId) && !(isMark && area === "events") ? { kind: "catalog", key: { libraryId, resourceId }, isRelease: area === "releases" && !isMark } : null;
  const log = /^\.studio\/local\/([a-z]+)\/\d{8}\.json$/.exec(path)?.[1];
  if (log) return [...LOGS_FIRST, ...LOGS_LAST].includes(log) ? { kind: "log", name: log } : null;
  const name = DATABASES.find((one) => path === databasePath(one) || path === `${databasePath(one)}.manifest.json`);
  if (name) return { kind: "database", name };
  const [workflow, task, attempt, ...more] = path.startsWith(`${LOCAL}/workflows/`) ? parts[3].split(".") : [];
  return parts.length === 4 && more.length === 0 && isId("workflow", workflow) && isId("task", task) && isId("attempt", attempt) ? { kind: "started" } : null;
}
