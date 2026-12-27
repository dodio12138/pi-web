// What the resolver may know about releases, read from the disk at one moment:
// the approved sources, the release records, their lifecycle, and the manifests
// from the content store (M1-ADR-0025). The registry index holds the same
// (M1-ADR-0026). Reads only.

import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { canonicalBytes, compareCodeUnits } from "#protocol/canonical.ts";
import { DEFAULT_DECODE_LIMITS, decodeJson } from "#protocol/decode.ts";
import { blobDigest, revisionDigestInput } from "#protocol/digest.ts";
import { StudioError, type PublicError } from "#protocol/errors.ts";
import { isId, type ResourceKey, type StudioId } from "#protocol/ids.ts";
import type { ResourceManifest } from "#protocol/manifest.ts";
import { digestOf } from "#protocol/sha256.ts";
import { RELEASES_PATH, releaseLog, type ReleaseEntry } from "#registry/catalog.ts";
import { readDocument, type ContentReader, type ContentStore } from "#registry/content-store.ts";
import { readableLibraries } from "#registry/grants.ts";
import { EVENTS_PATH, headsOf, readResource, type ReleaseState, type ResourceHeads } from "#registry/lifecycle.ts";
import { entryName, namesIn } from "#registry/numbered-log.ts";
import { SOURCES, isSupported, readSources, sourceLog, unsupportedType, type Source } from "#registry/sources.ts";
import type { CatalogSnapshot, Lifecycle, ResolverPolicy, SnapshotRelease } from "#resolver/types.ts";
import { fileError } from "#storage/files.ts";

/** Something the snapshot had to leave out. Its library is incomplete; without one, every library is. */
export interface SnapshotProblem {
  libraryId?: StudioId<"library">;
  resourceId?: StudioId<"resource">;
  version?: string;
  sourceId?: StudioId<"source">;
  error: PublicError;
}
export interface CatalogOptions {
  studioRoot: string;
  store: ContentStore;
}
interface ReadingOptions {
  /** Stops the reading, which is then CANCELLED. */
  signal?: AbortSignal;
  /** For one who asks again and again: holds the last catalog, which is read anew when a log has changed since. What was damaged since then is not noticed. */
  memory?: CatalogMemory;
}
export interface CatalogMemory { studioRoot?: string; catalog?: Catalog }
export interface SnapshotOptions extends CatalogOptions, ReadingOptions {
  /** What the resolver allows; passed on in the snapshot as it is. */
  policy: ResolverPolicy;
  /** The project that reads: nothing in its snapshot says that there are other libraries. Null is the person who owns the Studio and sees everything; it is never assumed. */
  projectId: StudioId<"project"> | null;
}
export interface SnapshotReport {
  snapshot: CatalogSnapshot;
  /** Empty exactly when every source is complete. */
  problems: SnapshotProblem[];
}

/** A snapshot before a resolver's policy is added. */
export interface Catalog extends Omit<CatalogSnapshot, "policy"> {
  problems: SnapshotProblem[];
  /** What `catalogState` said when the logs stood like this. */
  state: string;
}

/** Sweeps before giving up on a catalog that never stands still. */
const MAX_SWEEPS = 100;
/** Resources read at the same time. */
const WIDTH = 8;
/** As text, a manifest may be several times as long as the draft's YAML, which is limited to 1 MiB. */
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MANIFEST_LIMITS = { maxBytes: MAX_MANIFEST_BYTES, maxDepth: DEFAULT_DECODE_LIMITS.maxDepth, maxNodes: 2 * DEFAULT_DECODE_LIMITS.maxNodes };

/** How far every log goes, and where it ends. */
interface Sweep {
  sources: number;
  sourcesEnd: string;
  resources: { key: ResourceKey; heads: ResourceHeads; ends: string[] }[];
  problems: SnapshotProblem[];
}

/** Runs `work`, and turns a failure we can name into a problem. */
async function noting(problems: SnapshotProblem[], where: Omit<SnapshotProblem, "error">, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (!(error instanceof StudioError)) throw error;
    problems.push({ ...where, error: error.toPublic() });
  }
}

/** The IDs below a directory of releases and the same one of events: a resource of which only events are left was lost. */
async function idsIn<K extends "library" | "resource">(studioRoot: string, kind: K, path: string, problems: SnapshotProblem[]): Promise<StudioId<K>[]> {
  const names = new Set<string>();
  for (const area of [EVENTS_PATH, RELEASES_PATH]) for (const name of await namesIn(studioRoot, `${area}${path}`, releaseLog.damaged)) names.add(name);
  const ids = [...names].filter((name): name is StudioId<K> => isId(kind, name)).sort(compareCodeUnits);
  // It may be one of ours that was renamed.
  if (ids.length < names.size) problems.push({ ...(path ? { libraryId: path.slice(1) as StudioId<"library"> } : {}), error: releaseLog.damaged().toPublic() });
  return ids;
}

/**
 * Which file a log's last entry is. Entries are never changed, but a whole log
 * can be exchanged for another of the same length, by restoring a copy or by
 * changing the Git branch, and that one ends in another file.
 */
async function endOf(studioRoot: string, path: string, last: number): Promise<string> {
  if (last === 0) return "";
  const { ino, ctimeNs } = await lstat(join(studioRoot, path, entryName(last)), { bigint: true }).catch((error: unknown) => { throw fileError(error); });
  return `${ino}:${ctimeNs}`;
}

async function sweep(studioRoot: string, signal?: AbortSignal): Promise<Sweep> {
  const { last: sources } = await sourceLog.list(studioRoot, SOURCES);
  const sourcesEnd = await endOf(studioRoot, SOURCES.path, sources);
  const problems: SnapshotProblem[] = [];
  const resources: Sweep["resources"] = [];
  await noting(problems, {}, async () => {
    for (const libraryId of await idsIn(studioRoot, "library", "", problems)) {
      await noting(problems, { libraryId }, async () => {
        for (const resourceId of await idsIn(studioRoot, "resource", `/${libraryId}`, problems)) {
          // No failure with a name, so it is not noted as one.
          signal?.throwIfAborted();
          const key = { libraryId, resourceId };
          await noting(problems, key, async () => {
            const { heads } = await headsOf(studioRoot, key);
            const end = (area: string, last: number) => endOf(studioRoot, `${area}/${libraryId}/${resourceId}`, last);
            resources.push({ key, heads, ends: [await end(RELEASES_PATH, heads.releases), await end(EVENTS_PATH, heads.events)] });
          });
        }
      });
    }
  });
  return { sources, sourcesEnd, resources, problems };
}

const stateOf = (found: Sweep) => digestOf(Buffer.from(JSON.stringify(found)));

/**
 * What tells one state of all logs from another, for whoever keeps something
 * made from them. One sweep is enough to find that nothing has changed: every
 * log only grows, so if it now ends where it ended then, it did not change in
 * between, and all of them stood like that when this sweep began.
 */
export async function catalogState(studioRoot: string, signal?: AbortSignal): Promise<string> {
  return stateOf(await sweep(studioRoot, signal));
}

/** Every library with an approved source or a record here. What cannot be listed is a problem that `readCatalog` reports. */
export async function catalogLibraries(studioRoot: string): Promise<StudioId<"library">[]> {
  const found = new Set((await readSources(studioRoot)).map(({ libraryId }) => libraryId));
  await noting([], {}, async () => { for (const libraryId of await idsIn(studioRoot, "library", "", [])) found.add(libraryId); });
  return [...found].sort(compareCodeUnits);
}

/**
 * The state of all logs at one moment. They only ever grow, so two sweeps with
 * the same result prove that everything stood exactly so between the two.
 */
async function standingStill(studioRoot: string, signal?: AbortSignal): Promise<Sweep> {
  let before = await sweep(studioRoot, signal);
  for (let count = 1; count < MAX_SWEEPS; count += 1) {
    const now = await sweep(studioRoot, signal);
    if (JSON.stringify(now) === JSON.stringify(before)) return now;
    before = now;
  }
  throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "The catalog kept changing while it was read.", retryable: true });
}

export async function readManifest(store: ContentReader, { record, kind, slug }: Pick<ReleaseEntry, "record" | "kind" | "slug">): Promise<ResourceManifest> {
  const bytes = await readDocument(store, { kind: "manifest", digest: record.revisionDigest, maxBytes: MAX_MANIFEST_BYTES });
  const manifest = revisionDigestInput(decodeJson(bytes, MANIFEST_LIMITS) as unknown as ResourceManifest);
  const { identity } = manifest;
  // A sound manifest of another release is not enough.
  const isOwn = identity.libraryId === record.libraryId && identity.resourceId === record.resourceId && identity.slug === slug && manifest.kind === kind && manifest.version === record.version;
  if (!isOwn || (blobDigest(canonicalBytes(manifest)) as string) !== record.revisionDigest) throw releaseLog.damaged();
  return manifest;
}

/** The content is not there, or is another one: no failure of the disk. */
export const isContentLost = ({ code, details }: StudioError): boolean => code === "INTEGRITY_FAILED" || (code === "SOURCE_UNAVAILABLE" && (details as { reason: string }).reason === "missingBlob");

/** What a release may be used for now. Without its source's approval nothing new is built on it, but what was built stays. */
export const standing = (lifecycle: Lifecycle, source: Source): Lifecycle =>
  (source.status === "withdrawn" && (lifecycle === "published" || lifecycle === "deprecated") ? "yanked" : lifecycle);

/**
 * A source that wrote the release or one of its events and was never approved
 * here for the library; such a release is not trusted. An event may loosen a
 * state, so its source counts like the release's own.
 */
export function strangerOf(sources: readonly Source[], { entry: { record }, events }: ReleaseState): StudioId<"source"> | undefined {
  const isApproved = (id: string) => sources.some((source) => source.sourceId === id && source.libraryId === record.libraryId);
  return [record.sourceId, ...events.map(({ event }) => event.sourceId)].find((id) => !isApproved(id));
}
export const neverApproved = () => new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This source was never approved for the library." });

/** All that `readCatalogSnapshot` gives a caller who may see everything, and the state it was read from. */
export async function readCatalog({ studioRoot, store, signal, memory }: CatalogOptions & ReadingOptions): Promise<Catalog> {
  if (memory?.catalog && memory.studioRoot === studioRoot && memory.catalog.state === await catalogState(studioRoot, signal)) return memory.catalog;
  const logs = await standingStill(studioRoot, signal);
  const state = stateOf(logs);
  const { sources: changes, resources, problems } = logs;
  const sources = await readSources(studioRoot, changes);
  for (const { sourceId, libraryId, type } of sources) if (!isSupported(type)) problems.push({ libraryId, sourceId, error: unsupportedType(type).toPublic() });

  const releases: { at: string; release: SnapshotRelease }[] = [];
  const add = async (key: ResourceKey, state: ReleaseState, sequence: number) => {
    const { entry, lifecycle } = state;
    const { version, sourceId, revisionDigest } = entry.record;
    const stranger = strangerOf(sources, state);
    if (stranger) {
      problems.push({ ...key, version, sourceId: stranger, error: neverApproved().toPublic() });
      return;
    }
    const source = sources.find((known) => known.sourceId === sourceId)!;
    await noting(problems, { ...key, version }, async () => {
      const manifest = await readManifest(store, entry).catch((error: unknown) => {
        // Nothing may be built on it any more, so what it said is missing to nobody. That is the way out when nobody has it.
        if (lifecycle === "revoked" && error instanceof StudioError && isContentLost(error)) return null;
        throw error;
      });
      if (!manifest) return;
      releases.push({ at: `${key.libraryId}/${key.resourceId}/${String(sequence).padStart(8, "0")}`, release: { sourceId, revisionDigest, lifecycle: standing(lifecycle, source), manifest } });
    });
  };
  const queue = resources.values();
  await Promise.all(Array.from({ length: WIDTH }, async () => {
    for (const { key, heads } of queue) {
      signal?.throwIfAborted();
      await noting(problems, key, async () => {
        const { releases: found } = await readResource(studioRoot, key, heads);
        for (const [index, release] of found.entries()) await add(key, release, index + 1);
      });
    }
  }));

  const order = (problem: SnapshotProblem) => JSON.stringify([problem.libraryId ?? "", problem.resourceId ?? "", problem.version ?? "", problem.sourceId ?? "", problem.error]);
  problems.sort((a, b) => compareCodeUnits(order(a), order(b)));
  releases.sort((a, b) => compareCodeUnits(a.at, b.at));
  const catalog: Catalog = {
    sources: sources.map(({ sourceId, libraryId }) => {
      const isIncomplete = problems.some((problem) => problem.libraryId === undefined || problem.libraryId === libraryId);
      // Counts the entries of the library's logs, which are only ever added: it never falls, and rises with every change. Of what cannot be listed nothing is counted.
      const generation = resources.reduce((sum, { key, heads }) => (key.libraryId === libraryId ? sum + heads.releases + heads.events : sum), 0);
      return { sourceId, libraryId, generation, complete: !isIncomplete, ...(isIncomplete ? { incompleteReason: "metadata" as const } : {}) };
    }),
    releases: releases.map(({ release }) => release),
    problems,
    state,
  };
  // What could not be read can be repaired without a word in any log.
  if (memory) Object.assign(memory, { studioRoot, catalog: problems.length === 0 ? catalog : undefined });
  return catalog;
}

/**
 * The catalog as the resolver takes it. The same files give the same snapshot.
 * Whatever cannot be read, or comes from a source that was never approved here,
 * is left out, makes its library incomplete and is listed in `problems`.
 * Throws when the approved sources themselves cannot be read.
 */
export async function readCatalogSnapshot({ policy, projectId, ...from }: SnapshotOptions): Promise<SnapshotReport> {
  const { sources, releases, problems } = await readCatalog(from).catch((error: unknown) => {
    throw from.signal?.aborted ? new StudioError("CANCELLED", { reason: "requested" }) : error;
  });
  // Left out by mistake, it is no project, and that is an error below.
  if (projectId === null) return { snapshot: { sources, releases, policy }, problems };
  const readable = await readableLibraries(from.studioRoot, projectId);
  return {
    snapshot: { sources: sources.filter(({ libraryId }) => readable.has(libraryId)), releases: releases.filter(({ manifest }) => readable.has(manifest.identity.libraryId)), policy },
    problems: problemsIn(readable, problems),
  };
}

/** Those about these libraries, and those that may concern any library and name none. */
export const problemsIn = (libraries: ReadonlySet<string>, problems: readonly SnapshotProblem[]) => problems.filter(({ libraryId }) => libraryId === undefined || libraries.has(libraryId));
