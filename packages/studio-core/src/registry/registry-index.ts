// The registry index: what the catalog holds, in a form that can be searched
// (M1-ADR-0026).
//
//   .studio/db/registry-index.sqlite
//
// It is a copy and never the authority: it may be deleted at any time, nothing
// waits for it, and publishing does not know it. Every search first compares it
// with the logs on the disk, and makes it again when they say something else.

import { basename } from "node:path";
import semver from "semver";
import { StudioError, invalid } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import type { ResourceKey, StudioId } from "#protocol/ids.ts";
import type { ResourceKind, ResourceManifest } from "#protocol/manifest.ts";
import { treeChecker, type ContentProblem } from "#registry/content-store.ts";
import { readableLibraries } from "#registry/grants.ts";
import { catalogState, problemsIn, readCatalog, type Catalog, type CatalogOptions, type SnapshotProblem } from "#registry/snapshot.ts";
import type { Lifecycle, SnapshotRelease } from "#resolver/types.ts";
import { ensureDirectory } from "#storage/files.ts";
import { containsSymbols, defineDatabase, indexText, matchQuery, openDatabase, rebuildDatabase, type ReadHandle, type WriteHandle } from "#storage/index.ts";

const INDEX_DIRECTORY = ".studio/db";
const INDEX_PATH = `${INDEX_DIRECTORY}/registry-index.sqlite`;

/** An index of another version is made again, not migrated. Whatever changes what `fill` stores needs a new migration, so that old ones are recognised. */
export const registryIndex = defineDatabase({
  name: "registryIndex",
  applicationId: 0x53745201,
  authority: "rebuildable",
  migrations: [{
    version: 1,
    name: "releases, their text and problems",
    sql: `
      -- One row: the state of the logs this was made from. NULL when something could not be read.
      CREATE TABLE catalog (state TEXT) STRICT;
      CREATE TABLE releases (
        release_rowid INTEGER PRIMARY KEY,
        library_id TEXT NOT NULL, resource_id TEXT NOT NULL,
        -- ord: the version's place among those of the resource. SQL cannot compare versions.
        version TEXT NOT NULL, ord INTEGER NOT NULL CHECK (ord >= 1),
        lifecycle TEXT NOT NULL CHECK (lifecycle IN ('published', 'deprecated', 'yanked', 'archived', 'revoked')),
        kind TEXT NOT NULL, slug TEXT NOT NULL,
        -- name, description and tags as JSON, because they may hold characters that SQLite does not keep.
        metadata TEXT NOT NULL,
        UNIQUE (library_id, resource_id, version), UNIQUE (library_id, resource_id, ord)
      ) STRICT;
      -- Its rowid is the release's.
      CREATE VIRTUAL TABLE release_text USING fts5(name, slug, tags, description, tokenize = 'ascii');
      -- library_id: NULL when the problem may concern every library.
      CREATE TABLE problems (ord INTEGER PRIMARY KEY, library_id TEXT, problem TEXT NOT NULL) STRICT;
    `,
  }],
});

function fill(handle: WriteHandle, { state, releases, problems }: Catalog): void {
  // What could not be read may be repaired without a trace in the logs, so with problems the index is good for one answer only.
  handle.run("INSERT INTO catalog (state) VALUES (?)", problems.length > 0 ? null : state);
  for (const [index, problem] of problems.entries()) handle.run("INSERT INTO problems (ord, library_id, problem) VALUES (?, ?, ?)", index + 1, problem.libraryId ?? null, JSON.stringify(problem));

  const byResource = Map.groupBy(releases, ({ manifest: { identity } }) => `${identity.libraryId}/${identity.resourceId}`);
  for (const versions of byResource.values()) {
    const ordered = [...versions].sort((a, b) => semver.compare(a.manifest.version, b.manifest.version));
    for (const [index, release] of ordered.entries()) addRelease(handle, release, index + 1);
  }
}

function addRelease(handle: WriteHandle, { lifecycle, manifest }: SnapshotRelease, ord: number): void {
  const { identity: { libraryId, resourceId, slug }, kind, version, metadata: { name, description, tags } } = manifest;
  const { rowid } = handle.get<{ rowid: number }>(`
    INSERT INTO releases (library_id, resource_id, version, ord, lifecycle, kind, slug, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING release_rowid AS rowid`,
  libraryId, resourceId, version, ord, lifecycle, kind, slug, JSON.stringify({ name, description, tags }))!;
  handle.run("INSERT INTO release_text (rowid, name, slug, tags, description) VALUES (?, ?, ?, ?, ?)", rowid, indexText(name), indexText(slug), indexText(tags.join(" ")), indexText(description));
}

export interface SearchQuery {
  /** The libraries to look in. None means no results. May be left out for a project only. */
  libraries?: readonly string[];
  /** Answers as this project sees it: from the libraries it may read now, and with nothing that depends on others. Without it the caller has decided about the libraries. */
  projectId?: StudioId<"project">;
  /** Words that must all occur in a resource's name, slug, tags or description; words in an alphabet also as the beginning of longer ones. Without it every resource is listed. */
  text?: string;
  kind?: ResourceKind;
  /** Also releases that are yanked, archived or revoked, which nobody should start to use. */
  all?: boolean;
}
export interface FoundResource extends ResourceKey {
  /** The newest version in one of the states asked for. The text is searched in this one, and what follows is about it. */
  version: string;
  lifecycle: Lifecycle;
  kind: ResourceKind;
  slug: string;
  name: string;
  /** What it is for, in the words of its author: a name alone rarely tells which one to choose. */
  description: string;
  /** How many other versions are in one of the states asked for. */
  otherVersions: number;
}
export interface SearchReport {
  /** Best match first; without a text by slug. */
  resources: FoundResource[];
  /** What could not be read. Unless this is empty, there may be more than `resources` says. */
  problems: SnapshotProblem[];
}

const DISCOVERABLE: Lifecycle[] = ["published", "deprecated"];
const EVERY_STATE: Lifecycle[] = [...DISCOVERABLE, "yanked", "archived", "revoked"];

interface FoundRow { library_id: string; resource_id: string; version: string; lifecycle: Lifecycle; kind: ResourceKind; slug: string; metadata: string; versions: number }

/**
 * No score is returned: bm25 counts words over every library, so its value would
 * tell something about the others (M0-ADR-0012). So would the order it gives. A
 * project gets those first whose name or slug has all the words, then by slug.
 */
function find(handle: ReadHandle, { libraries = [], projectId, text, kind, all = false }: SearchQuery, match: string | null): SearchReport {
  const allowed = JSON.stringify(libraries);
  const problems = handle.all<{ problem: string }>("SELECT problem FROM problems WHERE library_id IS NULL OR library_id IN (SELECT value FROM json_each(?)) ORDER BY ord", allowed)
    .map(({ problem }) => JSON.parse(problem) as SnapshotProblem);
  // Nothing in the text can be searched for.
  if (text !== undefined && match === null) return { resources: [], problems };
  const rows = handle.all<FoundRow>(`
    WITH shown AS (
      SELECT library_id, resource_id, max(ord) AS ord, count(*) AS versions FROM releases
      WHERE library_id IN (SELECT value FROM json_each(?)) AND lifecycle IN (SELECT value FROM json_each(?))
      GROUP BY library_id, resource_id
    )
    SELECT releases.*, shown.versions FROM shown JOIN releases USING (library_id, resource_id, ord)
    ${match === null ? "" : "JOIN release_text ON release_text.rowid = releases.release_rowid"}
    WHERE releases.kind = coalesce(?, releases.kind) ${match === null ? "" : "AND release_text MATCH ?"}
    ORDER BY ${match === null ? "" : projectId === undefined ? "bm25(release_text, 4.0, 4.0, 2.0, 1.0)," : "release_rowid NOT IN (SELECT rowid FROM release_text WHERE release_text MATCH ?),"} slug, library_id, resource_id`,
  allowed, JSON.stringify(all ? EVERY_STATE : DISCOVERABLE), kind ?? null, ...(match === null ? [] : [match]), ...(match === null || projectId === undefined ? [] : [`{name slug} : (${match})`]));

  const resources = rows.flatMap((row): FoundResource[] => {
    const { name, description, tags } = JSON.parse(row.metadata) as ResourceManifest["metadata"];
    if (text !== undefined && !containsSymbols(text, [name, row.slug, ...tags, description])) return [];
    const key = { libraryId: row.library_id, resourceId: row.resource_id } as ResourceKey;
    return [{ ...key, version: row.version, lifecycle: row.lifecycle, kind: row.kind, slug: row.slug, name, description, otherVersions: row.versions - 1 }];
  });
  return { resources, problems };
}

/** Makes the index again from the files, and reads from it before anybody else can write it. */
async function remake<T>({ studioRoot, store }: CatalogOptions, read: (handle: ReadHandle) => T): Promise<{ catalog: Catalog; result: T; quarantined: string | null }> {
  const catalog = await readCatalog({ studioRoot, store });
  await ensureDirectory(studioRoot, INDEX_DIRECTORY);
  const { absolutePath: path } = await resolveInsideRoot(studioRoot, INDEX_PATH);
  let result: T;
  const { quarantined } = await rebuildDatabase({ path, definition: registryIndex, populate: (handle) => { fill(handle, catalog); result = read(handle); } });
  return { catalog, result: result!, quarantined };
}

/** What `read` finds in the index if that was made from this state of the logs, or null. */
async function readIfCurrent<T>(studioRoot: string, state: string, read: (handle: ReadHandle) => T): Promise<T | null> {
  const { absolutePath: path, type } = await resolveInsideRoot(studioRoot, INDEX_PATH);
  if (type === "missing") return null;
  try {
    const db = openDatabase({ path, definition: registryIndex });
    try {
      // In one transaction, so the rows are those of the state that was checked.
      return db.read((handle) => (handle.get("SELECT 1 FROM catalog WHERE state = ?", state) ? read(handle) : null));
    } finally {
      db.close();
    }
  } catch (error) {
    // Damaged, unfinished, or of another version: making it again helps, or says why it cannot.
    if (error instanceof StudioError) return null;
    throw error;
  }
}

export interface SearchOptions extends CatalogOptions, SearchQuery {}

/**
 * The resources that match, one entry each, as the catalog stood at some moment
 * of this call. The answer is read in the same transaction that either finds
 * the index current or has just filled it, so it does not matter what other
 * processes do to the index before or after.
 */
export async function searchRegistry({ studioRoot, store, ...query }: SearchOptions): Promise<SearchReport> {
  const { libraries, projectId } = query;
  if (!Array.isArray(libraries) && (libraries !== undefined || projectId === undefined)) throw invalid([{ pointer: "/libraries", rule: "schema.type" }], "SearchOptions");
  // Before anything is opened: a text that is refused says nothing about the index.
  const match = query.text === undefined ? null : matchQuery(query.text, { beginnings: true });
  const search = async (among: readonly string[]) => {
    const read = (handle: ReadHandle) => find(handle, { ...query, libraries: among }, match);
    return await readIfCurrent(studioRoot, await catalogState(studioRoot), read) ?? (await remake({ studioRoot, store }, read)).result;
  };
  if (projectId === undefined) return search(libraries!);
  const readable = await readableLibraries(studioRoot, projectId);
  const { resources, problems } = await search([...readable].filter((libraryId) => libraries?.includes(libraryId) ?? true));
  // Asked again now that all is read, since a grant may have ended meanwhile.
  const still = await readableLibraries(studioRoot, projectId);
  return { resources: resources.filter(({ libraryId }) => still.has(libraryId)), problems: problemsIn(still, problems) };
}

export interface RebuildIndexOptions extends CatalogOptions {
  /** Also reads back every file of every release. */
  verify?: boolean;
}
export type IndexProblem = SnapshotProblem & Partial<Pick<ContentProblem, "object">>;
export interface RebuildReport {
  resources: number;
  releases: number;
  /** What is not in the index because it could not be read, and with `verify` content that is missing or damaged, named by `object`. */
  problems: IndexProblem[];
  /** The name under which a damaged index was kept, in the same directory. */
  quarantined: string | null;
}

/** Makes the index again, whatever is there. The same files give the same rows. */
export async function rebuildRegistryIndex({ studioRoot, store, verify = false }: RebuildIndexOptions): Promise<RebuildReport> {
  const { catalog: { releases, problems }, result: resources, quarantined } = await remake({ studioRoot, store }, (handle) =>
    handle.get<{ count: number }>("SELECT count(*) AS count FROM (SELECT DISTINCT library_id, resource_id FROM releases)")!.count);
  const found: IndexProblem[] = [...problems];
  const check = treeChecker(store);
  for (const { manifest: { identity: { libraryId, resourceId }, version, treeDigest } } of verify ? releases : []) {
    for (const problem of await check(treeDigest)) found.push({ libraryId, resourceId, version, ...problem });
  }
  return { resources, releases: releases.length, problems: found, quarantined: quarantined && basename(quarantined) };
}
